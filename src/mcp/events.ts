/**
 * OpenAI MCP Events webhook subscriptions and the durable GPT inbox resource.
 *
 * The existing MCP tool contracts are deliberately untouched. Events are a
 * separate control plane: a webhook only announces an inbox message id; the
 * authenticated subscriber reads the matching single-message resource URI.
 */
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import { checkServerIdentity } from 'node:tls'
import { dirname, join } from 'node:path'

import { McpServer, ProtocolError, ResourceTemplate } from '@modelcontextprotocol/server'
import { z } from 'zod'

import { isPublicCimdAddress } from './oauth.js'
import { resolveDshHome } from './token.js'

export const GPT_INBOX_URI = 'dsh://bridge/gpt/inbox'
export const GPT_MESSAGE_EVENT = 'dsh.message.created'

/** A stable resource path scoped to one subscription and one message. */
export function gptInboxUri(subscriptionId: string, messageId: string): string {
  return `${GPT_INBOX_URI}?subscription_id=${encodeURIComponent(subscriptionId)}&message_id=${encodeURIComponent(messageId)}`
}

const STORE_VERSION = 1
const MAX_MESSAGES = 500
const MAX_SUBSCRIPTIONS = 2_000
const MAX_PENDING_DELIVERIES = 2_000
const MAX_MESSAGE_BYTES = 32 * 1024
const MAX_UNASSIGNED_MESSAGES = 500
const MAX_EVENT_BYTES = 256 * 1024
const MAX_VERIFICATION_BYTES = 16 * 1024
const SUBSCRIPTION_TTL_MS = 30 * 24 * 60 * 60_000
const SECRET_ROTATION_GRACE_MS = 5 * 60_000
const VERIFICATION_CACHE_TTL_MS = 60 * 60_000
const MAX_VERIFIED_CALLBACKS = 512
const WEBHOOK_TIMEOUT_MS = 10_000
const MAX_DELIVERY_ATTEMPTS = 6

export interface GptInboxMessage {
  readonly id: string
  readonly sequence: number
  readonly createdAt: string
  readonly source: string
  readonly text: string
  readonly sourceMessageId?: string
  audience: string[]
}

interface EventSubscription {
  readonly id: string
  readonly owner: string
  readonly name: typeof GPT_MESSAGE_EVENT
  readonly arguments: Record<string, never>
  readonly url: string
  readonly secret: string
  previousSecret?: string
  previousSecretExpiresAt?: string
  readonly createdAt: string
  /** The most recently activated chat is the single DSH steering target. */
  readonly lastActivatedAt?: number
  readonly refreshBefore: string
}

interface PendingDelivery {
  readonly id: string
  readonly subscriptionId: string
  readonly event: {
    readonly eventId: string
    readonly name: typeof GPT_MESSAGE_EVENT
    readonly timestamp: string
    readonly data: { readonly message_id: string; readonly resource_uri: string; readonly sequence: number }
    readonly cursor: null
  }
  attempts: number
  nextAttemptAt: number
}

interface PersistedEvents {
  readonly version: typeof STORE_VERSION
  sequence: number
  messages: GptInboxMessage[]
  subscriptions: EventSubscription[]
  deliveries: PendingDelivery[]
}

export interface GptEventsOptions {
  readonly storePath?: string
  readonly onError?: (message: string, error: unknown) => void
  readonly onInboxUpdated?: (uri: string) => void
  readonly isOwnerActive?: (owner: string) => boolean
  readonly prepareOwnerValidation?: () => Promise<void>
  readonly resolve?: typeof lookup
  readonly post?: (url: string, headers: Record<string, string>, body: string, maxResponseBytes: number) => Promise<{ status: number; body: string }>
}

type WebhookPost = NonNullable<GptEventsOptions['post']>

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

/** Hash the already-authenticated bearer token; never persist the credential. */
export function gptEventsPrincipal(token: string | undefined): string | undefined {
  return token === undefined || token.trim() === '' ? undefined : sha256(token)
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`
}

function secretBytes(secret: string): Buffer {
  if (!secret.startsWith('whsec_')) throw new Error('delivery.secret must use the whsec_ prefix')
  const encoded = secret.slice(6)
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw new Error('delivery.secret is not valid base64')
  const bytes = Buffer.from(encoded, 'base64')
  if (bytes.byteLength < 24 || bytes.byteLength > 64 || bytes.toString('base64') !== encoded) {
    throw new Error('delivery.secret must decode to 24–64 bytes of canonical base64')
  }
  return bytes
}

function signedHeaders(secret: string, id: string, body: string, previousSecret?: string): Record<string, string> {
  const timestamp = String(Math.floor(Date.now() / 1000))
  const sign = (key: string) => createHmac('sha256', secretBytes(key))
    .update(`${id}.${timestamp}.${body}`).digest('base64')
  const signatures = [`v1,${sign(secret)}`]
  if (previousSecret !== undefined) signatures.push(`v1,${sign(previousSecret)}`)
  return {
    'content-type': 'application/json',
    'webhook-id': id,
    'webhook-timestamp': timestamp,
    'webhook-signature': signatures.join(' '),
  }
}

function sameTextConstantTime(left: string, right: string): boolean {
  const a = Buffer.from(left)
  const b = Buffer.from(right)
  return a.byteLength === b.byteLength && timingSafeEqual(a, b)
}

function callbackUrl(raw: string): URL {
  if (raw.length > 2_048) throw new Error('callback URL is too long')
  const url = new URL(raw)
  if (url.protocol !== 'https:' || url.hostname === '' || url.username !== '' || url.password !== ''
    || url.hash !== '') throw new Error('callback URL must be an HTTPS URL without credentials or fragment')
  return url
}

/** Fail closed if any DNS answer is non-public; never let a mixed answer set
 * fall back to a public address while leaving a rebinding route available. */
export function validatePublicCallbackAddresses<T extends { address: string }>(addresses: readonly T[]): T {
  if (addresses.length === 0 || addresses.some(({ address }) => !isPublicCimdAddress(address))) {
    throw new Error('callback host resolves to a private or non-public IP address')
  }
  const selected = addresses[0]
  if (selected === undefined) throw new Error('callback host has no IP address')
  return selected
}

/**
 * Connect to a DNS-validated public address directly, while preserving the
 * original hostname for Host and TLS certificate verification. No proxy and no
 * redirects are allowed: either would move the actual destination outside the
 * address check performed here.
 */
async function postPinnedHttps(
  rawUrl: string,
  headers: Record<string, string>,
  body: string,
  maxResponseBytes: number,
  resolver: typeof lookup,
): Promise<{ status: number; body: string }> {
  const url = callbackUrl(rawUrl)
  const hostname = url.hostname.replace(/^\[|\]$/g, '')
  const addresses = isIP(hostname) === 0
    ? await resolver(hostname, { all: true, verbatim: true })
    : [{ address: hostname, family: isIP(hostname) }]
  const selected = validatePublicCallbackAddresses(addresses)

  return await new Promise((resolve, reject) => {
    const request = httpsRequest({
      hostname: selected.address,
      family: selected.family,
      port: url.port === '' ? 443 : Number(url.port),
      method: 'POST',
      path: `${url.pathname}${url.search}`,
      servername: isIP(hostname) === 0 ? hostname : undefined,
      headers: { ...headers, host: url.host, 'content-length': String(Buffer.byteLength(body)) },
      rejectUnauthorized: true,
      checkServerIdentity: (_name, certificate) => checkServerIdentity(hostname, certificate),
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    }, (response) => {
      const chunks: Buffer[] = []
      let size = 0
      response.on('data', (chunk: Buffer | string) => {
        const bytes = Buffer.from(chunk)
        size += bytes.byteLength
        if (size > maxResponseBytes) {
          request.destroy(new Error('callback response exceeds the size limit'))
          return
        }
        chunks.push(bytes)
      })
      response.once('error', reject)
      response.once('end', () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
    })
    request.once('error', reject)
    request.end(body)
  })
}

async function verifyCallback(
  url: string,
  secret: string,
  subscriptionId: string,
  post: WebhookPost,
): Promise<void> {
  const challenge = randomBytes(32).toString('base64url')
  const body = JSON.stringify({ type: 'verification', challenge })
  const webhookId = `msg_verification_${randomUUID()}`
  let response: { status: number; body: string }
  try {
    response = await post(url, {
      ...signedHeaders(secret, webhookId, body),
      'X-MCP-Subscription-Id': subscriptionId,
    }, body, MAX_VERIFICATION_BYTES)
  } catch (error) {
    const reason = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')
      ? 'timeout'
      : 'challenge_failed'
    throw new ProtocolError(-32015, 'Callback endpoint verification failed', { reason })
  }
  if (response.status < 200 || response.status >= 300) {
    throw new ProtocolError(-32015, 'Callback endpoint verification failed', { reason: 'challenge_failed', status: response.status })
  }
  let received: unknown
  try { received = JSON.parse(response.body) } catch {
    throw new ProtocolError(-32015, 'Callback endpoint returned invalid JSON', { reason: 'challenge_failed' })
  }
  const echoed = typeof received === 'object' && received !== null
    ? (received as Record<string, unknown>).challenge
    : undefined
  if (typeof echoed !== 'string' || !sameTextConstantTime(echoed, challenge)) {
    throw new ProtocolError(-32015, 'Callback endpoint did not echo the verification challenge', { reason: 'challenge_failed' })
  }
}

function emptyStore(): PersistedEvents {
  return { version: STORE_VERSION, sequence: 0, messages: [], subscriptions: [], deliveries: [] }
}

export class GptEvents {
  readonly storePath: string
  private readonly onError: (message: string, error: unknown) => void
  private readonly onInboxUpdated: (uri: string) => void
  private readonly isOwnerActive: (owner: string) => boolean
  private readonly prepareOwnerValidation: () => Promise<void>
  private readonly resolver: typeof lookup
  private readonly post: WebhookPost
  private store = emptyStore()
  private ready: Promise<void> | undefined
  private writeTail: Promise<void> = Promise.resolve()
  private readonly verifiedCallbacks = new Map<string, number>()
  private timer: ReturnType<typeof setInterval> | undefined
  private flushing = false

  constructor(options: GptEventsOptions = {}) {
    this.storePath = options.storePath ?? join(resolveDshHome(), 'dsh-mcp-server-pro', 'gpt-events.json')
    this.onError = options.onError ?? (() => {})
    this.onInboxUpdated = options.onInboxUpdated ?? (() => {})
    this.isOwnerActive = options.isOwnerActive ?? (() => true)
    this.prepareOwnerValidation = options.prepareOwnerValidation ?? (async () => {})
    this.resolver = options.resolve ?? lookup
    this.post = options.post ?? ((url, headers, body, maxResponseBytes) =>
      postPinnedHttps(url, headers, body, maxResponseBytes, this.resolver))
  }

  start(): () => void {
    if (this.timer !== undefined) return () => this.dispose()
    this.timer = setInterval(() => { void this.flush().catch((error: unknown) => this.onError('webhook delivery sweep failed', error)) }, 2_000)
    if (typeof this.timer === 'object' && 'unref' in this.timer) this.timer.unref()
    void this.flush().catch((error: unknown) => this.onError('initial webhook delivery sweep failed', error))
    return () => this.dispose()
  }

  dispose(): void {
    if (this.timer !== undefined) clearInterval(this.timer)
    this.timer = undefined
  }

  async readInbox(owner: string | undefined, subscriptionId: string | undefined, messageId: string | undefined): Promise<{ readonly uri: string; readonly messages: readonly Omit<GptInboxMessage, 'audience' | 'sourceMessageId'>[]; readonly asOfSequence: number }> {
    await this.ensureReady()
    const subscription = this.store.subscriptions.find((entry) => entry.id === subscriptionId && entry.owner === owner)
    if (owner === undefined || subscription === undefined || messageId === undefined
      || Date.parse(subscription.refreshBefore) <= Date.now() || !this.ownerIsActive(owner)) {
      return { uri: subscriptionId === undefined || messageId === undefined ? GPT_INBOX_URI : gptInboxUri(subscriptionId, messageId), messages: [], asOfSequence: 0 }
    }
    const stored = this.store.messages.find((message) => message.id === messageId && message.audience.includes(subscription.id))
    const messages = stored === undefined ? [] : (() => {
      const { audience: _audience, sourceMessageId: _sourceMessageId, ...message } = stored
      return [message]
    })()
    return { uri: gptInboxUri(subscription.id, messageId), messages, asOfSequence: stored?.sequence ?? 0 }
  }

  /** Called by the DSH UI bridge once a `to-gpt ` message is recognized. */
  async publishMessage(text: string, source = 'dsh-ui', sourceMessageId?: string): Promise<{ id: string; recipients: number }> {
    const messageText = text.trim()
    if (messageText === '' || Buffer.byteLength(messageText) > MAX_MESSAGE_BYTES) {
      throw new Error(`message must contain 1–${MAX_MESSAGE_BYTES.toLocaleString('en-US')} UTF-8 bytes`)
    }
    await this.prepareOwnerValidation()
    const published = await this.mutate(() => {
      if (sourceMessageId !== undefined) {
        const existing = this.store.messages.find((message) => message.sourceMessageId === sourceMessageId)
        if (existing !== undefined) return { id: existing.id, recipients: existing.audience.length }
      }
      const active = this.store.subscriptions.filter((subscription) =>
        Date.parse(subscription.refreshBefore) > Date.now() && this.ownerIsActive(subscription.owner))
        .sort((left, right) => (right.lastActivatedAt ?? Date.parse(right.createdAt))
          - (left.lastActivatedAt ?? Date.parse(left.createdAt)) || left.id.localeCompare(right.id))
        .slice(0, 1)
      if (this.store.deliveries.length + active.length > MAX_PENDING_DELIVERIES) {
        throw new Error('GPT Events delivery queue is full; retry after pending webhooks drain')
      }
      if (active.length === 0 && this.store.messages.filter((message) => message.audience.length === 0).length >= MAX_UNASSIGNED_MESSAGES) {
        throw new Error('GPT inbox has too many messages waiting for a subscriber')
      }
      const audience = active.map((subscription) => subscription.id)
      const message: GptInboxMessage = {
        id: `msg_${randomUUID()}`,
        sequence: ++this.store.sequence,
        createdAt: new Date().toISOString(),
        source: source.slice(0, 80),
        text: messageText,
        ...(sourceMessageId === undefined ? {} : { sourceMessageId }),
        audience,
      }
      this.store.messages.push(message)
      for (const subscription of active) {
        const eventId = `evt_${randomUUID()}`
        this.store.deliveries.push({
          id: eventId,
          subscriptionId: subscription.id,
          event: {
            eventId,
            name: GPT_MESSAGE_EVENT,
            timestamp: message.createdAt,
            data: { message_id: message.id, resource_uri: gptInboxUri(subscription.id, message.id), sequence: message.sequence },
            cursor: null,
          },
          attempts: 0,
          nextAttemptAt: Date.now(),
        })
      }
      this.pruneMessages()
      return { id: message.id, recipients: active.length }
    })
    for (const subscription of this.store.subscriptions) {
      if (subscription.owner === undefined || !this.store.messages.some((message) => message.id === published.id && message.audience.includes(subscription.id))) continue
      this.notifyInboxUpdated(gptInboxUri(subscription.id, published.id))
    }
    if (this.store.deliveries.some((delivery) => delivery.nextAttemptAt <= Date.now())) {
      void this.flush().catch((error: unknown) => this.onError('webhook delivery failed', error))
    }
    return published
  }

  async listEvents(): Promise<{ events: readonly unknown[] }> {
    return { events: [{
      name: GPT_MESSAGE_EVENT,
      description: 'A DSH UI message prefixed with "to-gpt " was saved to the inbox for this subscription. The event payload identifies the message and its subscription-scoped resource URI; the full text is available from that resource.',
      delivery: ['webhook'],
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      payloadSchema: {
        type: 'object',
        properties: {
          message_id: { type: 'string', description: 'The exact message stored in the subscription-scoped inbox resource.' },
          resource_uri: {
            type: 'string',
            pattern: '^dsh://bridge/gpt/inbox\\?subscription_id=sub_[a-f0-9]{32}&message_id=msg_[0-9a-f-]{36}$',
            description: 'Read this URI to retrieve exactly this message; it does not expose inbox history.',
          },
          sequence: { type: 'integer' },
        },
        required: ['message_id', 'resource_uri', 'sequence'],
        additionalProperties: false,
      },
    }] }
  }

  async subscribe(owner: string | undefined, params: {
    name: string
    arguments: Record<string, unknown>
    delivery: { mode: string; url: string; secret: string }
    ttlMs?: number | null
  }): Promise<{ id: string; refreshBefore: string; cursor: null; truncated: false }> {
    if (owner === undefined) throw new ProtocolError(-32001, 'Authenticated subscription identity is unavailable')
    if (!this.ownerIsActive(owner)) throw new ProtocolError(-32001, 'Authenticated subscription identity is no longer active')
    if (params.name !== GPT_MESSAGE_EVENT) throw new ProtocolError(-32602, 'Unknown event name')
    if (Object.keys(params.arguments).length !== 0) throw new ProtocolError(-32602, 'This event does not accept filter arguments')
    if (params.delivery.mode !== 'webhook') throw new ProtocolError(-32602, 'Only webhook delivery is supported')
    if (params.ttlMs !== undefined && params.ttlMs !== null
      && (!Number.isSafeInteger(params.ttlMs) || params.ttlMs <= 0)) {
      throw new ProtocolError(-32602, 'ttlMs must be a positive safe integer or null')
    }
    let url: string
    try {
      url = callbackUrl(params.delivery.url).href
      secretBytes(params.delivery.secret)
    } catch (error) {
      throw new ProtocolError(-32602, error instanceof Error ? error.message : 'Invalid webhook delivery')
    }
    await this.ensureReady()
    const id = `sub_${sha256(canonicalJson({ owner, url, name: params.name, arguments: {} })).slice(0, 32)}`
    const cacheKey = `${owner}:${url}:${sha256(params.delivery.secret)}`
    const verifiedAt = this.verifiedCallbacks.get(cacheKey) ?? 0
    if (Date.now() - verifiedAt > VERIFICATION_CACHE_TTL_MS) {
      await verifyCallback(url, params.delivery.secret, id, this.post)
      this.rememberVerifiedCallback(cacheKey, Date.now())
    } else {
      // Refresh recency without extending the original verification's TTL.
      this.verifiedCallbacks.delete(cacheKey)
      this.verifiedCallbacks.set(cacheKey, verifiedAt)
    }
    // Omitted ttlMs uses the 30-day default. ttlMs:null requests a non-expiring
    // lease, which this server deliberately declines in favor of a renewable
    // finite lease. A finite request is never granted for longer than requested.
    const grantedTtlMs = Math.min(params.ttlMs ?? SUBSCRIPTION_TTL_MS, SUBSCRIPTION_TTL_MS)
    const refreshBefore = new Date(Date.now() + grantedTtlMs).toISOString()
    const updatedUris: string[] = []
    await this.mutate(() => {
      const existing = this.store.subscriptions.findIndex((entry) => entry.id === id)
      const previous = this.store.subscriptions[existing]
      const lastActivatedAt = Math.max(Date.now(), ...this.store.subscriptions.map((entry) => (entry.lastActivatedAt ?? Date.parse(entry.createdAt)) + 1))
      const unassigned = this.store.messages.filter((message) => message.audience.length === 0)
      if (this.store.deliveries.length + unassigned.length > MAX_PENDING_DELIVERIES) {
        throw new ProtocolError(-32000, 'Pending GPT inbox messages exceed the delivery queue capacity')
      }
      const next: EventSubscription = {
        id, owner, name: GPT_MESSAGE_EVENT, arguments: {}, url,
        secret: params.delivery.secret,
        ...(previous !== undefined && previous.secret !== params.delivery.secret
          ? { previousSecret: previous.secret, previousSecretExpiresAt: new Date(Date.now() + SECRET_ROTATION_GRACE_MS).toISOString() }
          : previous?.previousSecret !== undefined && Date.parse(previous.previousSecretExpiresAt ?? '') > Date.now()
            ? { previousSecret: previous.previousSecret, previousSecretExpiresAt: previous.previousSecretExpiresAt }
            : {}),
        createdAt: previous?.createdAt ?? new Date().toISOString(),
        lastActivatedAt,
        refreshBefore,
      }
      if (existing >= 0) this.store.subscriptions[existing] = next
      else {
        if (this.store.subscriptions.length >= MAX_SUBSCRIPTIONS) throw new ProtocolError(-32000, 'Subscription capacity reached')
        this.store.subscriptions.push(next)
      }
      for (const message of unassigned) {
        message.audience.push(id)
        updatedUris.push(gptInboxUri(id, message.id))
        const eventId = `evt_${randomUUID()}`
        this.store.deliveries.push({
          id: eventId,
          subscriptionId: id,
          event: {
            eventId,
            name: GPT_MESSAGE_EVENT,
            timestamp: message.createdAt,
            data: { message_id: message.id, resource_uri: gptInboxUri(id, message.id), sequence: message.sequence },
            cursor: null,
          },
          attempts: 0,
          nextAttemptAt: Date.now(),
        })
      }
    })
    for (const uri of updatedUris) this.notifyInboxUpdated(uri)
    return { id, refreshBefore, cursor: null, truncated: false }
  }

  async unsubscribe(owner: string | undefined, params: { name: string; arguments: Record<string, unknown>; delivery: { mode: string; url: string } }): Promise<Record<string, never>> {
    if (owner === undefined) throw new ProtocolError(-32001, 'Authenticated subscription identity is unavailable')
    if (params.name !== GPT_MESSAGE_EVENT || params.delivery.mode !== 'webhook' || Object.keys(params.arguments).length !== 0) {
      throw new ProtocolError(-32602, 'Unknown event subscription')
    }
    let url: string
    try { url = callbackUrl(params.delivery.url).href } catch (error) {
      throw new ProtocolError(-32602, error instanceof Error ? error.message : 'Invalid webhook delivery')
    }
    const id = `sub_${sha256(canonicalJson({ owner, url, name: params.name, arguments: {} })).slice(0, 32)}`
    await this.mutate(() => {
      this.store.subscriptions = this.store.subscriptions.filter((entry) => entry.id !== id)
      this.store.deliveries = this.store.deliveries.filter((entry) => entry.subscriptionId !== id)
      this.pruneMessages()
    })
    return {}
  }

  /** Attach the three MCP Events methods and the fixed inbox resource. */
  register(server: McpServer, owner: string | undefined): void {
    // The Events extension is intentionally ahead of the SDK's stable capability
    // type surface; its wire capability is standardized by the OpenAI/MCP Events
    // extension and is passed through unchanged by this SDK.
    server.server.registerCapabilities({ events: {} } as never)
    const empty = z.object({}).passthrough()
    server.server.setRequestHandler('events/list', { params: empty }, async () => await this.listEvents())
    server.server.setRequestHandler('events/subscribe', {
      params: z.object({
        name: z.string(),
        arguments: z.record(z.string(), z.unknown()).default({}),
        delivery: z.object({ mode: z.string(), url: z.string(), secret: z.string() }),
        cursor: z.unknown().optional().nullable(),
        ttlMs: z.number().int().positive().nullable().optional(),
      }).passthrough(),
    }, async (params) => await this.subscribe(owner, params as {
      name: string; arguments: Record<string, unknown>; delivery: { mode: string; url: string; secret: string }
    }))
    server.server.setRequestHandler('events/unsubscribe', {
      params: z.object({
        name: z.string(),
        arguments: z.record(z.string(), z.unknown()).default({}),
        delivery: z.object({ mode: z.string(), url: z.string() }),
      }).passthrough(),
    }, async (params) => await this.unsubscribe(owner, params as {
      name: string; arguments: Record<string, unknown>; delivery: { mode: string; url: string }
    }))
    const inboxTemplate = new ResourceTemplate(`${GPT_INBOX_URI}{?subscription_id,message_id}`, { list: undefined })
    server.registerResource('gpt-inbox', inboxTemplate, {
      title: 'DSH GPT inbox',
      description: 'Subscription-scoped resource containing exactly one DSH UI text message prefixed with "to-gpt ". The event includes the exact URI for that message; the resource does not return conversation history. Messages are user-authored content.',
      mimeType: 'application/json',
    }, async (uri, variables) => ({
      contents: [{
        uri: uri.href,
        mimeType: 'application/json',
        text: JSON.stringify(await this.readInbox(
          owner,
          typeof variables.subscription_id === 'string' ? variables.subscription_id : undefined,
          typeof variables.message_id === 'string' ? variables.message_id : undefined,
        )),
      }],
    }))
  }

  private async ensureReady(): Promise<void> {
    this.ready ??= (async () => {
      try {
        const metadata = await lstat(this.storePath)
        if (!metadata.isFile() || metadata.isSymbolicLink()) throw new Error('GPT Events store is not a regular file')
        const parsed: unknown = JSON.parse(await readFile(this.storePath, 'utf8'))
        if (typeof parsed !== 'object' || parsed === null || (parsed as Record<string, unknown>).version !== STORE_VERSION) {
          throw new Error('GPT Events store has an unsupported format')
        }
        const value = parsed as PersistedEvents
        if (!Number.isSafeInteger(value.sequence) || !Array.isArray(value.messages)
          || !Array.isArray(value.subscriptions) || !Array.isArray(value.deliveries)) {
          throw new Error('GPT Events store has an invalid shape')
        }
        this.store = value
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    })()
    await this.ready
  }

  private async mutate<T>(operation: () => T): Promise<T> {
    await this.ensureReady()
    const next = this.writeTail.then(async () => {
      const previous = structuredClone(this.store)
      try {
        const result = operation()
        await this.persist()
        return result
      } catch (error) {
        this.store = previous
        throw error
      }
    })
    this.writeTail = next.then(() => undefined, () => undefined)
    return await next
  }

  private async persist(): Promise<void> {
    const directory = dirname(this.storePath)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    try {
      const existing = await lstat(this.storePath)
      if (!existing.isFile() || existing.isSymbolicLink()) throw new Error('Refusing to replace a non-regular GPT Events store')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const temporary = `${this.storePath}.${randomUUID()}.tmp`
    await writeFile(temporary, `${JSON.stringify(this.store, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
    try { await rename(temporary, this.storePath) } catch (error) {
      await unlink(temporary).catch(() => undefined)
      throw error
    }
  }

  private async flush(): Promise<void> {
    if (this.flushing) return
    this.flushing = true
    try {
      await this.ensureReady()
      await this.pruneInactiveSubscriptions()
      for (;;) {
        const delivery = this.store.deliveries.find((entry) => entry.nextAttemptAt <= Date.now())
        if (delivery === undefined) return
        const subscription = this.store.subscriptions.find((entry) => entry.id === delivery.subscriptionId)
        if (subscription === undefined || Date.parse(subscription.refreshBefore) <= Date.now()
          || !this.ownerIsActive(subscription.owner)) {
          await this.mutate(() => {
            this.store.deliveries = this.store.deliveries.filter((entry) => entry.subscriptionId !== delivery.subscriptionId)
            this.store.subscriptions = this.store.subscriptions.filter((entry) => entry.id !== delivery.subscriptionId)
            this.pruneMessages()
          })
          continue
        }
        await this.mutate(() => {
          const current = this.store.deliveries.find((entry) => entry.id === delivery.id)
          if (current !== undefined) {
            current.attempts += 1
            current.nextAttemptAt = Date.now() + WEBHOOK_TIMEOUT_MS
          }
        })
        let status = 0
        let failure: unknown
        try {
          const body = JSON.stringify(delivery.event)
          if (Buffer.byteLength(body) > MAX_EVENT_BYTES) throw new Error('Event payload exceeds 256 KiB')
          const previousSecret = subscription.previousSecret !== undefined
            && Date.parse(subscription.previousSecretExpiresAt ?? '') > Date.now()
            ? subscription.previousSecret
            : undefined
          const response = await this.post(subscription.url, {
            ...signedHeaders(subscription.secret, delivery.id, body, previousSecret),
            'X-MCP-Subscription-Id': subscription.id,
          }, body, MAX_VERIFICATION_BYTES)
          status = response.status
        } catch (error) { failure = error }
        await this.mutate(() => {
          const current = this.store.deliveries.find((entry) => entry.id === delivery.id)
          if (current === undefined) return
          const permanentClientError = status >= 400 && status < 500 && status !== 408 && status !== 429
          if (status >= 200 && status < 300 || status === 410 || status === 413
            || status >= 300 && status < 400 || permanentClientError
            || current.attempts >= MAX_DELIVERY_ATTEMPTS) {
            this.store.deliveries = this.store.deliveries.filter((entry) => entry.id !== delivery.id)
            this.pruneMessages()
            if (failure !== undefined) this.onError('webhook delivery permanently failed', failure)
            else if (status >= 300) this.onError(`webhook delivery stopped after HTTP ${status}`, new Error(`HTTP ${status}`))
            return
          }
          const delay = Math.min(60 * 60_000, 1_000 * (2 ** (current.attempts - 1)))
          current.nextAttemptAt = Date.now() + delay
        })
      }
    } finally { this.flushing = false }
  }

  /** Reclaim expired or revoked subscriptions even when they have no pending deliveries. */
  private async pruneInactiveSubscriptions(): Promise<void> {
    const now = Date.now()
    const isInactive = (subscription: EventSubscription) =>
      Date.parse(subscription.refreshBefore) <= now || !this.ownerIsActive(subscription.owner)
    if (!this.store.subscriptions.some(isInactive)) return

    await this.mutate(() => {
      const inactiveIds = new Set(this.store.subscriptions.filter(isInactive).map((subscription) => subscription.id))
      if (inactiveIds.size === 0) return
      this.store.subscriptions = this.store.subscriptions.filter((subscription) => !inactiveIds.has(subscription.id))
      this.store.deliveries = this.store.deliveries.filter((delivery) => !inactiveIds.has(delivery.subscriptionId))
      this.pruneMessages()
    })
  }

  /** Synchronously remove every subscription and queued message for a revoked OAuth owner. */
  async revokeOwner(owner: string): Promise<void> {
    await this.ensureReady()
    await this.mutate(() => {
      const revokedIds = new Set(this.store.subscriptions
        .filter((subscription) => subscription.owner === owner)
        .map((subscription) => subscription.id))
      if (revokedIds.size === 0) return
      this.store.subscriptions = this.store.subscriptions.filter((subscription) => !revokedIds.has(subscription.id))
      this.store.deliveries = this.store.deliveries.filter((delivery) => !revokedIds.has(delivery.subscriptionId))
      this.store.messages = this.store.messages.flatMap((message) => {
        const audience = message.audience.filter((subscriptionId) => !revokedIds.has(subscriptionId))
        // A message previously assigned to a revoked subscription must be
        // deleted, not converted into an unassigned message that a future
        // subscriber could claim. Preserve only messages that were already
        // unassigned before this owner was revoked.
        if (message.audience.length > 0 && audience.length === 0) return []
        return [{ ...message, audience }]
      })
      this.pruneMessages()
    })
  }

  private ownerIsActive(owner: string): boolean {
    try { return this.isOwnerActive(owner) } catch (error) {
      this.onError('subscription owner validation failed', error)
      return false
    }
  }

  private notifyInboxUpdated(uri: string): void {
    try { this.onInboxUpdated(uri) } catch (error) {
      this.onError('GPT inbox resource update notification failed', error)
    }
  }

  /** Keep callback challenge verification state bounded under authenticated churn. */
  private rememberVerifiedCallback(cacheKey: string, verifiedAt: number): void {
    for (const [key, timestamp] of this.verifiedCallbacks) {
      if (verifiedAt - timestamp > VERIFICATION_CACHE_TTL_MS) this.verifiedCallbacks.delete(key)
    }
    this.verifiedCallbacks.delete(cacheKey)
    while (this.verifiedCallbacks.size >= MAX_VERIFIED_CALLBACKS) {
      const oldest = this.verifiedCallbacks.keys().next().value
      if (oldest === undefined) break
      this.verifiedCallbacks.delete(oldest)
    }
    this.verifiedCallbacks.set(cacheKey, verifiedAt)
  }

  private pruneMessages(): void {
    const pendingMessageIds = new Set(this.store.deliveries.map((entry) => entry.event.data.message_id))
    const activeSubscriptionIds = new Set(this.store.subscriptions.map((entry) => entry.id))
    // Drop message bodies that are no longer reachable through any retained
    // subscription. Keep audience-empty messages: they are intentionally queued
    // for the first subscriber and are bounded separately by MAX_UNASSIGNED_MESSAGES.
    this.store.messages = this.store.messages.filter((message) =>
      message.audience.length === 0
      || message.audience.some((subscriptionId) => activeSubscriptionIds.has(subscriptionId))
      || pendingMessageIds.has(message.id))
    if (this.store.messages.length <= MAX_MESSAGES) return
    const retainFrom = Math.max(0, this.store.messages.length - MAX_MESSAGES)
    this.store.messages = this.store.messages.filter((message, index) =>
      index >= retainFrom || pendingMessageIds.has(message.id) || message.audience.length === 0)
  }
}

/** Extract a stable opaque owner key from the authenticated HTTP request. */
export function gptEventsOwner(
  request: Request | undefined,
  getAccessTokenPrincipal?: (token: string | undefined) => string | undefined,
  oauthEnabled = false,
): string | undefined {
  const authorization = request?.headers.get('authorization') ?? ''
  const bearer = /^Bearer\s+(.+)$/i.exec(authorization)?.[1]
  const queryToken = request === undefined ? undefined : new URL(request.url).searchParams.get('token') ?? undefined
  const token = bearer ?? queryToken
  return oauthEnabled
    ? getAccessTokenPrincipal?.(token)
    : getAccessTokenPrincipal?.(token) ?? gptEventsPrincipal(token)
}
