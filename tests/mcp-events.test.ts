import { createHmac, randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { GPT_MESSAGE_EVENT, GptEvents, gptEventsOwner, gptEventsPrincipal, gptOutboxUri, validatePublicCallbackAddresses } from '../src/mcp/events.js'
import { EndpointPushes } from '../src/mcp/push.js'
import { TOKEN, boot, readJsonRpc, rpc, stubDriver, testConfig } from './harness.js'

describe('MCP Events GPT inbox', () => {
  let directory: string
  let storePath: string
  const owner = gptEventsPrincipal('test-bearer-token')!
  const secret = `whsec_${randomBytes(32).toString('base64')}`

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'dsh-mcp-events-'))
    storePath = join(directory, 'gpt-events.json')
  })

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true })
  })

  it('uses the OAuth grant principal when OAuth is enabled and a bearer hash only for static-token mode', () => {
    const request = new Request('https://mcp.example.test/mcp', { headers: { authorization: 'Bearer access-token' } })
    expect(gptEventsOwner(request, () => undefined, true)).toBeUndefined()
    expect(gptEventsOwner(request, () => undefined, false)).toBe(gptEventsPrincipal('access-token'))
    expect(gptEventsOwner(request, () => 'oauth-grant:stable')).toBe('oauth-grant:stable')
  })

  it('bounds callback challenge verification cache and evicts the least-recently-used entry', () => {
    const events = new GptEvents({ storePath })
    const internals = events as unknown as {
      rememberVerifiedCallback: (key: string, verifiedAt: number) => void
      verifiedCallbacks: Map<string, number>
    }
    for (let index = 0; index < 513; index += 1) {
      internals.rememberVerifiedCallback(`callback-${index}`, 1_000)
    }
    expect(internals.verifiedCallbacks.size).toBe(512)
    expect(internals.verifiedCallbacks.has('callback-0')).toBe(false)
    expect(internals.verifiedCallbacks.has('callback-512')).toBe(true)

    // Touch callback-1 to make it most-recently-used, then insert a new key.
    // The new insertion must evict callback-2, not the refreshed callback-1.
    internals.rememberVerifiedCallback('callback-1', 1_001)
    internals.rememberVerifiedCallback('callback-513', 1_002)
    expect(internals.verifiedCallbacks.size).toBe(512)
    expect(internals.verifiedCallbacks.has('callback-1')).toBe(true)
    expect(internals.verifiedCallbacks.has('callback-2')).toBe(false)
    expect(internals.verifiedCallbacks.has('callback-513')).toBe(true)
  })

  it('creates a subscription and publishes the message on its originating session outbox', async () => {
    const calls: Array<{ headers: Record<string, string>; body: string }> = []
    const onInboxUpdated = vi.fn()
    const post = vi.fn(async (_url: string, headers: Record<string, string>, body: string) => {
      calls.push({ headers, body })
      const event = JSON.parse(body) as Record<string, unknown>
      const id = headers['webhook-id']!
      const timestamp = headers['webhook-timestamp']!
      const expected = createHmac('sha256', Buffer.from(secret.slice(6), 'base64'))
        .update(`${id}.${timestamp}.${body}`).digest('base64')
      expect(headers['webhook-signature']).toBe(`v1,${expected}`)
      if (event.type === 'verification') return { status: 200, body: JSON.stringify({ challenge: event.challenge }) }
      expect(id).toBe(event.eventId)
      return { status: 202, body: '' }
    })
    const events = new GptEvents({ storePath, post, onInboxUpdated })
    const subscription = await events.subscribe(owner, {
      name: GPT_MESSAGE_EVENT,
      arguments: {},
      delivery: { mode: 'webhook', url: 'https://receiver.example.test/mcp-events', secret },
    })

    expect(subscription.id).toMatch(/^sub_[a-f0-9]{32}$/)
    expect(subscription.cursor).toBeNull()
    expect(subscription.truncated).toBe(false)
    expect(Date.parse(subscription.refreshBefore)).toBeGreaterThan(Date.now())
    expect(calls[0]?.headers['X-MCP-Subscription-Id']).toBe(subscription.id)
    expect(JSON.parse(calls[0]!.body)).toMatchObject({ type: 'verification' })

    const published = await events.publishMessage('请暂停当前任务，先检查这个变更。', 'dsh-ui', 'session-e2e:message-1', 'session-e2e')
    expect(published.recipients).toBe(1)
    expect(onInboxUpdated).toHaveBeenCalledOnce()
    expect(onInboxUpdated).toHaveBeenCalledWith(gptOutboxUri('session-e2e'))
    await vi.waitFor(() => expect(calls).toHaveLength(2))

    const delivered = JSON.parse(calls[1]!.body) as Record<string, unknown>
    expect(delivered).toMatchObject({
      name: GPT_MESSAGE_EVENT,
      data: { message_id: published.id, resource_uri: gptOutboxUri('session-e2e'), sequence: 1 },
      cursor: null,
    })
    expect(delivered).not.toHaveProperty('text')

    const inbox = await events.readInbox(owner, subscription.id, published.id)
    expect(inbox.messages).toHaveLength(1)
    expect(inbox.messages[0]).toMatchObject({ id: published.id, text: '请暂停当前任务，先检查这个变更。' })
    expect(inbox.uri).toBe(gptOutboxUri('session-e2e'))

    const restored = new GptEvents({ storePath, post })
    expect((await restored.readInbox(owner, subscription.id, published.id)).messages).toEqual(inbox.messages)
    const persisted = JSON.parse(await readFile(storePath, 'utf8')) as Record<string, unknown>
    expect(JSON.stringify(persisted)).not.toContain('test-bearer-token')
  })

  it('publishes the one-click test through standard resources/subscribe notifications without a webhook', async () => {
    const pushes = new EndpointPushes()
    const post = vi.fn()
    const events = new GptEvents({ storePath, post, onInboxUpdated: (uri) => pushes.resourceUpdatedNow(uri) })
    const own = await boot(stubDriver(), testConfig(), { gptEvents: events, pushes })
    const controller = new AbortController()
    try {
      const initialized = await rpc(own.url, {
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: { resources: { subscribe: true } },
          clientInfo: { name: 'resource-subscription-test', version: '1' },
        },
      })
      expect(initialized.status).toBe(200)
      const sessionId = initialized.headers.get('mcp-session-id')
      expect(sessionId).toBeTruthy()
      await rpc(own.url, {
        jsonrpc: '2.0', method: 'notifications/initialized',
      }, { protocolVersion: '2025-06-18', sessionId: sessionId! })

      const resourceUri = gptOutboxUri('session-resource-test')
      const subscribed = await rpc(own.url, {
        jsonrpc: '2.0', id: 2, method: 'resources/subscribe', params: { uri: resourceUri },
      }, { protocolVersion: '2025-06-18', sessionId: sessionId! })
      expect((await readJsonRpc(subscribed, 2)).result).toEqual({})

      const stream = await fetch(own.url, {
        method: 'GET',
        headers: {
          authorization: `Bearer ${TOKEN}`,
          'mcp-session-id': sessionId!,
          accept: 'text/event-stream',
        },
        signal: controller.signal,
      })
      expect(stream.status).toBe(200)
      expect(stream.headers.get('content-type')).toContain('text/event-stream')
      const body = stream.body
      if (body === null) throw new Error('Expected the MCP session event stream')
      const reader = body.getReader()
      const notificationPromise = (async () => {
        let buffer = ''
        for (;;) {
          const next = await reader.read()
          if (next.done) throw new Error('MCP event stream ended before resource update')
          buffer += new TextDecoder().decode(next.value, { stream: true })
          for (;;) {
            const boundary = buffer.indexOf('\n\n')
            if (boundary < 0) break
            const frame = buffer.slice(0, boundary)
            buffer = buffer.slice(boundary + 2)
            for (const line of frame.split('\n')) {
              if (!line.startsWith('data:')) continue
              const payload = JSON.parse(line.slice(5).trim()) as Record<string, unknown>
              if (payload.method === 'notifications/resources/updated') return payload
            }
          }
        }
      })()

      const result = await events.publishTestMessage('session-resource-test', '标准 MCP 资源订阅测试消息')
      expect(result.notification).toBe('notifications/resources/updated')
      let timeout: ReturnType<typeof setTimeout> | undefined
      const notification = await Promise.race([
        notificationPromise,
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(() => reject(new Error('Timed out waiting for resource update')), 3_000)
        }),
      ]).finally(() => { if (timeout !== undefined) clearTimeout(timeout) })
      expect(notification.params).toEqual({ uri: resourceUri })

      const read = await rpc(own.url, {
        jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: resourceUri },
      }, { protocolVersion: '2025-06-18', sessionId: sessionId! })
      const readBody = await readJsonRpc(read, 3) as { result?: { contents?: { text?: string }[] } }
      const outbox = JSON.parse(readBody.result?.contents?.[0]?.text ?? '{}') as { messages?: { id: string; text: string }[] }
      expect(outbox.messages).toContainEqual({
        id: result.messageId,
        sessionId: 'session-resource-test',
        sequence: 1,
        createdAt: expect.any(String),
        source: 'mcp-ui-test',
        text: '标准 MCP 资源订阅测试消息',
      })
      expect(post).not.toHaveBeenCalled()
    } finally {
      controller.abort()
      await own.stop()
    }
  })

  it('is idempotent and can unsubscribe without disturbing other owners', async () => {
    const calls: string[] = []
    const post = async (_url: string, _headers: Record<string, string>, body: string) => {
      const payload = JSON.parse(body) as Record<string, unknown>
      if (payload.type === 'verification') return { status: 200, body: JSON.stringify({ challenge: payload.challenge }) }
      calls.push(String(payload.eventId))
      return { status: 200, body: '' }
    }
    const events = new GptEvents({ storePath, post })
    const params = {
      name: GPT_MESSAGE_EVENT,
      arguments: {},
      delivery: { mode: 'webhook', url: 'https://receiver.example.test/hook', secret },
    }
    const first = await events.subscribe(owner, params)
    const refreshed = await events.subscribe(owner, params)
    const otherOwner = gptEventsPrincipal('another-token')!
    const other = await events.subscribe(otherOwner, params)
    expect(refreshed.id).toBe(first.id)
    expect(other.id).not.toBe(first.id)

    await events.unsubscribe(owner, { name: params.name, arguments: {}, delivery: { mode: 'webhook', url: params.delivery.url } })
    const published = await events.publishMessage('仅发送给仍然订阅的连接')
    expect(published.recipients).toBe(1)
    await vi.waitFor(() => expect(calls).toHaveLength(1))
    expect((await events.readInbox(owner, first.id, published.id)).messages).toHaveLength(0)
    expect((await events.readInbox(otherOwner, other.id, published.id)).messages).toHaveLength(1)
  })

  it('removes inbox bodies that become orphaned after unsubscribe', async () => {
    const calls: string[] = []
    const post = async (_url: string, _headers: Record<string, string>, body: string) => {
      const payload = JSON.parse(body) as Record<string, unknown>
      if (payload.type === 'verification') return { status: 200, body: JSON.stringify({ challenge: payload.challenge }) }
      calls.push(String(payload.eventId))
      return { status: 200, body: '' }
    }
    const events = new GptEvents({ storePath, post })
    const params = {
      name: GPT_MESSAGE_EVENT,
      arguments: {},
      delivery: { mode: 'webhook', url: 'https://receiver.example.test/orphan-cleanup', secret },
    }
    const subscription = await events.subscribe(owner, params)
    const published = await events.publishMessage('仅供即将取消的订阅读取')
    await vi.waitFor(() => expect(calls).toHaveLength(1))

    expect((await events.readInbox(owner, subscription.id, published.id)).messages).toHaveLength(1)
    await events.unsubscribe(owner, { name: params.name, arguments: {}, delivery: { mode: 'webhook', url: params.delivery.url } })

    const persisted = JSON.parse(await readFile(storePath, 'utf8')) as { messages: unknown[]; subscriptions: unknown[]; deliveries: unknown[] }
    expect(persisted.subscriptions).toHaveLength(0)
    expect(persisted.deliveries).toHaveLength(0)
    expect(persisted.messages).toHaveLength(0)
  })

  it('signs the secret-rotation grace window with both the new and previous keys', async () => {
    const previousSecret = secret
    const nextSecret = `whsec_${randomBytes(32).toString('base64')}`
    let eventHeaders: Record<string, string> | undefined
    let eventBody = ''
    const post = async (_url: string, headers: Record<string, string>, body: string) => {
      const payload = JSON.parse(body) as Record<string, unknown>
      if (payload.type === 'verification') return { status: 200, body: JSON.stringify({ challenge: payload.challenge }) }
      eventHeaders = headers
      eventBody = body
      return { status: 200, body: '' }
    }
    const events = new GptEvents({ storePath, post })
    const params = {
      name: GPT_MESSAGE_EVENT,
      arguments: {},
      delivery: { mode: 'webhook', url: 'https://receiver.example.test/rotate', secret: previousSecret },
    }
    const first = await events.subscribe(owner, params)
    await events.subscribe(owner, { ...params, delivery: { ...params.delivery, secret: nextSecret } })
    const published = await events.publishMessage('key rotation')
    expect(published.recipients).toBe(1)
    await vi.waitFor(() => expect(eventHeaders).toBeDefined())
    const id = eventHeaders!['webhook-id']!
    const timestamp = eventHeaders!['webhook-timestamp']!
    const signatureValues = eventHeaders!['webhook-signature']!.split(' ')
    const signatureFor = (key: string) => `v1,${createHmac('sha256', Buffer.from(key.slice(6), 'base64'))
      .update(`${id}.${timestamp}.${eventBody}`).digest('base64')}`
    expect(first.id).toMatch(/^sub_/)
    expect(signatureValues).toEqual([signatureFor(nextSecret), signatureFor(previousSecret)])
  })

  it('does not publish to subscriptions whose authenticated principal has been revoked', async () => {
    let active = true
    const delivered: string[] = []
    const post = async (_url: string, _headers: Record<string, string>, body: string) => {
      const payload = JSON.parse(body) as Record<string, unknown>
      if (payload.type === 'verification') return { status: 200, body: JSON.stringify({ challenge: payload.challenge }) }
      delivered.push(String(payload.eventId))
      return { status: 200, body: '' }
    }
    const events = new GptEvents({ storePath, post, isOwnerActive: () => active })
    await events.subscribe(owner, {
      name: GPT_MESSAGE_EVENT,
      arguments: {},
      delivery: { mode: 'webhook', url: 'https://receiver.example.test/revoked', secret },
    })
    active = false
    const published = await events.publishMessage('should not be delivered')
    expect(published.recipients).toBe(0)
    expect(delivered).toHaveLength(0)
  })

  it('reclaims expired subscriptions even when they have no pending deliveries', async () => {
    const post = async (_url: string, _headers: Record<string, string>, body: string) => {
      const payload = JSON.parse(body) as Record<string, unknown>
      return { status: 200, body: JSON.stringify({ challenge: payload.challenge }) }
    }
    const events = new GptEvents({ storePath, post })
    await events.subscribe(owner, {
      name: GPT_MESSAGE_EVENT,
      arguments: {},
      delivery: { mode: 'webhook', url: 'https://receiver.example.test/expired', secret },
      ttlMs: 1,
    })
    await new Promise((resolve) => setTimeout(resolve, 5))

    await (events as unknown as { flush: () => Promise<void> }).flush()
    const persisted = JSON.parse(await readFile(storePath, 'utf8')) as { subscriptions: unknown[] }
    expect(persisted.subscriptions).toHaveLength(0)
  })

  it('reclaims revoked subscriptions even when they have no pending deliveries', async () => {
    let active = true
    const post = async (_url: string, _headers: Record<string, string>, body: string) => {
      const payload = JSON.parse(body) as Record<string, unknown>
      return { status: 200, body: JSON.stringify({ challenge: payload.challenge }) }
    }
    const events = new GptEvents({ storePath, post, isOwnerActive: () => active })
    await events.subscribe(owner, {
      name: GPT_MESSAGE_EVENT,
      arguments: {},
      delivery: { mode: 'webhook', url: 'https://receiver.example.test/revoked-idle', secret },
    })
    active = false

    await (events as unknown as { flush: () => Promise<void> }).flush()
    const persisted = JSON.parse(await readFile(storePath, 'utf8')) as { subscriptions: unknown[] }
    expect(persisted.subscriptions).toHaveLength(0)
  })

  it('synchronously removes all subscriptions and message bodies for a revoked owner', async () => {
    const post = async (_url: string, _headers: Record<string, string>, body: string) => {
      const payload = JSON.parse(body) as Record<string, unknown>
      if (payload.type === 'verification') return { status: 200, body: JSON.stringify({ challenge: payload.challenge }) }
      return { status: 202, body: '' }
    }
    const events = new GptEvents({ storePath, post })
    const subscription = await events.subscribe(owner, {
      name: GPT_MESSAGE_EVENT,
      arguments: {},
      delivery: { mode: 'webhook', url: 'https://receiver.example.test/revoke-owner', secret },
    })
    const published = await events.publishMessage('revoke this owner and erase its orphaned inbox')
    expect((await events.readInbox(owner, subscription.id, published.id)).messages).toHaveLength(1)

    await events.revokeOwner(owner)

    expect((await events.readInbox(owner, subscription.id, published.id)).messages).toHaveLength(0)
    const persisted = JSON.parse(await readFile(storePath, 'utf8')) as {
      messages: unknown[]; subscriptions: unknown[]; deliveries: unknown[]
    }
    expect(persisted.subscriptions).toHaveLength(0)
    expect(persisted.deliveries).toHaveLength(0)
    expect(persisted.messages).toHaveLength(0)
  })

  it('rejects insecure callback URLs and malformed signing secrets before network access', async () => {
    const post = vi.fn()
    const events = new GptEvents({ storePath, post })
    await expect(events.subscribe(owner, {
      name: GPT_MESSAGE_EVENT,
      arguments: {},
      delivery: { mode: 'webhook', url: 'http://receiver.example.test/hook', secret },
    })).rejects.toThrow('HTTPS')
    await expect(events.subscribe(owner, {
      name: GPT_MESSAGE_EVENT,
      arguments: {},
      delivery: { mode: 'webhook', url: 'https://receiver.example.test/hook', secret: 'whsec_not-base64!' },
    })).rejects.toThrow('base64')
    expect(post).not.toHaveBeenCalled()
  })

  it('declines non-expiring subscriptions and returns a finite refresh deadline', async () => {
    const post = async (_url: string, _headers: Record<string, string>, body: string) => {
      const payload = JSON.parse(body) as Record<string, unknown>
      return { status: 200, body: JSON.stringify({ challenge: payload.challenge }) }
    }
    const events = new GptEvents({ storePath, post })
    const subscription = await events.subscribe(owner, {
      name: GPT_MESSAGE_EVENT,
      arguments: {},
      delivery: { mode: 'webhook', url: 'https://receiver.example.test/finite-lease', secret },
      ttlMs: null,
    })
    expect(typeof subscription.refreshBefore).toBe('string')
    expect(Date.parse(subscription.refreshBefore)).toBeGreaterThan(Date.now())
  })

  it('blocks private or mixed public/private DNS answers before opening a callback connection', async () => {
    const resolver = vi.fn(async () => [
      { address: '8.8.8.8', family: 4 as const },
      { address: '127.0.0.1', family: 4 as const },
    ]) as unknown as typeof import('node:dns/promises').lookup
    const events = new GptEvents({ storePath, resolve: resolver })
    await expect(events.subscribe(owner, {
      name: GPT_MESSAGE_EVENT,
      arguments: {},
      delivery: { mode: 'webhook', url: 'https://receiver.example.test/hook', secret },
    })).rejects.toThrow('Callback endpoint verification failed')
    expect(resolver).toHaveBeenCalledOnce()
    expect(() => validatePublicCallbackAddresses([
      { address: '8.8.8.8', family: 4 },
      { address: '127.0.0.1', family: 4 },
    ])).toThrow('private or non-public')
    expect(() => validatePublicCallbackAddresses([{ address: '127.0.0.1', family: 4 }]))
      .toThrow('private or non-public')
  })

  it('serves Events and the session-scoped outbox through the authenticated Streamable HTTP endpoint', async () => {
    const delivered: Record<string, unknown>[] = []
    const post = async (_url: string, _headers: Record<string, string>, body: string) => {
      const payload = JSON.parse(body) as Record<string, unknown>
      if (payload.type === 'verification') return { status: 200, body: JSON.stringify({ challenge: payload.challenge }) }
      delivered.push(payload)
      return { status: 202, body: '' }
    }
    const events = new GptEvents({ storePath, post })
    const own = await boot(stubDriver(), testConfig(), { gptEvents: events })
    try {
      const initialized = await rpc(own.url, {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'events-test', version: '1' } },
      })
      expect(initialized.status).toBe(200)
      const initBody = await readJsonRpc(initialized, 1) as {
        result?: { capabilities?: Record<string, unknown> }
      }
      expect(initBody.result?.capabilities).toHaveProperty('events')
      const sessionId = initialized.headers.get('mcp-session-id') ?? undefined

      const listed = await rpc(own.url, { jsonrpc: '2.0', id: 2, method: 'events/list', params: {} }, {
        protocolVersion: '2025-03-26', sessionId,
      })
      const listBody = await readJsonRpc(listed, 2) as { result?: { events?: { name: string }[] } }
      expect(listBody.result?.events?.map((event) => event.name)).toContain(GPT_MESSAGE_EVENT)

      const subscribed = await rpc(own.url, {
        jsonrpc: '2.0',
        id: 3,
        method: 'events/subscribe',
        params: {
          name: GPT_MESSAGE_EVENT,
          arguments: {},
          delivery: { mode: 'webhook', url: 'https://receiver.example.test/chatgpt', secret },
          cursor: null,
        },
      }, { protocolVersion: '2025-03-26', sessionId })
      const subscribeBody = await readJsonRpc(subscribed, 3) as { result?: { id?: string } }
      expect(subscribeBody.result?.id).toMatch(/^sub_/)

      const published = await events.publishMessage('来自 DSH UI 的测试消息', 'dsh-ui', 'http-session-test:message-1', 'http-session-test')
      await vi.waitFor(() => expect(delivered).toHaveLength(1))
      expect(delivered[0]).toMatchObject({ name: GPT_MESSAGE_EVENT, data: { message_id: published.id, resource_uri: gptOutboxUri('http-session-test') } })

      const read = await rpc(own.url, {
        jsonrpc: '2.0', id: 4, method: 'resources/read', params: { uri: gptOutboxUri('http-session-test') },
      }, { protocolVersion: '2025-03-26', sessionId })
      const readBody = await readJsonRpc(read, 4) as {
        result?: { contents?: { text?: string }[] }
      }
      const inbox = JSON.parse(readBody.result?.contents?.[0]?.text ?? '{}') as {
        messages?: { id: string; text: string }[]
      }
      expect(inbox.messages).toContainEqual({
        id: published.id,
        sessionId: 'http-session-test',
        sequence: 1,
        createdAt: expect.any(String),
        source: 'dsh-ui',
        text: '来自 DSH UI 的测试消息',
      })
    } finally {
      await own.stop()
    }
  })

  it('isolates resource reads by OAuth grant principal at the HTTP protocol boundary', async () => {
    const firstToken = 'oauth-access-token-first'
    const secondToken = 'oauth-access-token-second'
    const firstPrincipal = 'oauth-grant:first-authorization'
    const secondPrincipal = 'oauth-grant:second-authorization'
    const post = async (_url: string, _headers: Record<string, string>, body: string) => {
      const payload = JSON.parse(body) as Record<string, unknown>
      if (payload.type === 'verification') return { status: 200, body: JSON.stringify({ challenge: payload.challenge }) }
      return { status: 202, body: '' }
    }
    const events = new GptEvents({ storePath, post })
    await events.subscribe(firstPrincipal, {
      name: GPT_MESSAGE_EVENT,
      arguments: {},
      delivery: { mode: 'webhook', url: 'https://receiver.example.test/oauth-owner', secret },
    })
    await events.publishMessage('仅授权 A 可以读取这条消息')
    const oauth = {
      prepare: async () => {},
      isReservedPath: () => false,
      handle: async () => false,
      syncConfig: () => {},
      isEnabled: () => true,
      validateAccessToken: (token: string | undefined) => token === firstToken || token === secondToken,
      getAccessTokenPrincipal: (token: string | undefined) => token === firstToken
        ? firstPrincipal
        : token === secondToken ? secondPrincipal : undefined,
      isAccessTokenPrincipalActive: (principal: string) => principal === firstPrincipal || principal === secondPrincipal,
      revokeAccessTokenGrant: async () => true,
      challenge: () => 'Bearer realm="oauth-test"',
      paths: [],
    }
    const endpoint = await boot(stubDriver(), testConfig(), { gptEvents: events, oauth })
    try {
      const initialized = await rpc(endpoint.url, {
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'oauth-isolation-test', version: '1' } },
      }, { token: firstToken })
      expect(initialized.status).toBe(200)
      const sessionId = initialized.headers.get('mcp-session-id') ?? undefined
      const uri = gptOutboxUri('unscoped')

      const readAsFirst = await rpc(endpoint.url, {
        jsonrpc: '2.0', id: 2, method: 'resources/read', params: { uri },
      }, { token: firstToken, protocolVersion: '2025-03-26', sessionId })
      const firstBody = await readJsonRpc(readAsFirst, 2) as { result?: { contents?: { text?: string }[] } }
      const firstInbox = JSON.parse(firstBody.result?.contents?.[0]?.text ?? '{}') as { messages?: { text: string }[] }
      expect(firstInbox.messages?.map((message) => message.text)).toEqual(['仅授权 A 可以读取这条消息'])

      const initializedSecond = await rpc(endpoint.url, {
        jsonrpc: '2.0', id: 3, method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'oauth-isolation-test-second', version: '1' } },
      }, { token: secondToken })
      expect(initializedSecond.status).toBe(200)
      const secondSessionId = initializedSecond.headers.get('mcp-session-id') ?? undefined

      const readAsSecond = await rpc(endpoint.url, {
        jsonrpc: '2.0', id: 4, method: 'resources/read', params: { uri },
      }, { token: secondToken, protocolVersion: '2025-03-26', sessionId: secondSessionId })
      const secondBody = await readJsonRpc(readAsSecond, 4) as { result?: { contents?: { text?: string }[] } }
      const secondInbox = JSON.parse(secondBody.result?.contents?.[0]?.text ?? '{}') as { messages?: unknown[] }
      expect(secondInbox.messages).toEqual([])

      const rejected = await rpc(endpoint.url, {
        jsonrpc: '2.0', id: 5, method: 'resources/read', params: { uri },
      }, { token: 'not-a-valid-oauth-token', protocolVersion: '2025-03-26', sessionId: secondSessionId })
      expect(rejected.status).toBe(401)
    } finally {
      await endpoint.stop()
    }
  })

  it('queues messages before the first subscriber, drains them on subscribe, and deduplicates source message IDs', async () => {
    const delivered: Record<string, unknown>[] = []
    const post = async (_url: string, _headers: Record<string, string>, body: string) => {
      const payload = JSON.parse(body) as Record<string, unknown>
      if (payload.type === 'verification') return { status: 200, body: JSON.stringify({ challenge: payload.challenge }) }
      delivered.push(payload)
      return { status: 202, body: '' }
    }
    const events = new GptEvents({ storePath, post })
    const first = await events.publishMessage('arrived before GPT connected', 'dsh-ui', 'session-1:message-1')
    const duplicate = await events.publishMessage('arrived before GPT connected', 'dsh-ui', 'session-1:message-1')
    expect(first.id).toBe(duplicate.id)
    expect(first.recipients).toBe(0)
    expect((await events.readInbox(owner, undefined, first.id)).messages).toHaveLength(0)

    const subscription = await events.subscribe(owner, {
      name: GPT_MESSAGE_EVENT,
      arguments: {},
      delivery: { mode: 'webhook', url: 'https://receiver.example.test/queued', secret },
    })
    const stop = events.start()
    try {
      await vi.waitFor(() => expect(delivered).toHaveLength(1))
    } finally {
      stop()
    }
    const inbox = await events.readInbox(owner, subscription.id, first.id)
    expect(inbox.messages).toHaveLength(1)
    expect(inbox.messages[0]?.text).toBe('arrived before GPT connected')
    expect(inbox.messages[0]).not.toHaveProperty('sourceMessageId')
  })

  it('scopes a queued inbox message to the subscription that claimed it, even for the same OAuth principal', async () => {
    const post = async (_url: string, _headers: Record<string, string>, body: string) => {
      const payload = JSON.parse(body) as Record<string, unknown>
      if (payload.type === 'verification') return { status: 200, body: JSON.stringify({ challenge: payload.challenge }) }
      return { status: 202, body: '' }
    }
    const events = new GptEvents({ storePath, post })
    const queued = await events.publishMessage('belongs to the first ChatGPT subscription', 'dsh-ui', 'session-1:message-isolated')
    const first = await events.subscribe(owner, {
      name: GPT_MESSAGE_EVENT,
      arguments: {},
      delivery: { mode: 'webhook', url: 'https://receiver.example.test/chat-one', secret },
    })
    const second = await events.subscribe(owner, {
      name: GPT_MESSAGE_EVENT,
      arguments: {},
      delivery: { mode: 'webhook', url: 'https://receiver.example.test/chat-two', secret },
    })

    expect(first.id).not.toBe(second.id)
    expect((await events.readInbox(owner, first.id, queued.id)).messages.map((message) => message.text))
      .toEqual(['belongs to the first ChatGPT subscription'])
    expect((await events.readInbox(owner, second.id, queued.id)).messages).toHaveLength(0)

    const routed = await events.publishMessage('this goes to the most recently activated ChatGPT chat')
    expect(routed.recipients).toBe(1)
    expect((await events.readInbox(owner, first.id, queued.id)).messages.map((message) => message.text))
      .toEqual(['belongs to the first ChatGPT subscription'])
    expect((await events.readInbox(owner, second.id, routed.id)).messages.map((message) => message.text))
      .toEqual(['this goes to the most recently activated ChatGPT chat'])

    // publishMessage starts delivery in the background. Let the final persistence
    // mutation settle before afterEach removes this test's temporary store.
    const internals = events as unknown as { flushing: boolean; writeTail: Promise<void> }
    await vi.waitFor(() => expect(internals.flushing).toBe(false))
    await internals.writeTail
  })

  it('returns only the message named by the resource URI and never exposes prior inbox history', async () => {
    const delivered: Record<string, unknown>[] = []
    const post = async (_url: string, _headers: Record<string, string>, body: string) => {
      const payload = JSON.parse(body) as Record<string, unknown>
      if (payload.type === 'verification') return { status: 200, body: JSON.stringify({ challenge: payload.challenge }) }
      delivered.push(payload)
      return { status: 202, body: '' }
    }
    const events = new GptEvents({ storePath, post })
    const subscription = await events.subscribe(owner, {
      name: GPT_MESSAGE_EVENT,
      arguments: {},
      delivery: { mode: 'webhook', url: 'https://receiver.example.test/no-history', secret },
    })
    const first = await events.publishMessage('first independent instruction')
    const second = await events.publishMessage('second independent instruction')
    await vi.waitFor(() => expect(delivered).toHaveLength(2))

    const firstRead = await events.readInbox(owner, subscription.id, first.id)
    const secondRead = await events.readInbox(owner, subscription.id, second.id)
    expect(firstRead.messages.map((message) => message.text)).toEqual(['first independent instruction'])
    expect(secondRead.messages.map((message) => message.text)).toEqual(['second independent instruction'])
    expect(firstRead.asOfSequence).toBe(1)
    expect(secondRead.asOfSequence).toBe(2)
  })

  it('retries transient webhook failures with a stable event ID and a fresh signature timestamp', async () => {
    const attempts: { headers: Record<string, string>; body: string }[] = []
    const post = async (_url: string, headers: Record<string, string>, body: string) => {
      const payload = JSON.parse(body) as Record<string, unknown>
      if (payload.type === 'verification') return { status: 200, body: JSON.stringify({ challenge: payload.challenge }) }
      attempts.push({ headers, body })
      return { status: attempts.length === 1 ? 503 : 202, body: '' }
    }
    const events = new GptEvents({ storePath, post })
    await events.subscribe(owner, {
      name: GPT_MESSAGE_EVENT,
      arguments: {},
      delivery: { mode: 'webhook', url: 'https://receiver.example.test/retry', secret },
    })
    const stop = events.start()
    try {
      await events.publishMessage('retry this webhook')
      await vi.waitFor(() => expect(attempts).toHaveLength(2), { timeout: 5_000 })
    } finally {
      stop()
    }
    expect(attempts[0]?.headers['webhook-id']).toBe(attempts[1]?.headers['webhook-id'])
    expect(attempts[0]?.body).toBe(attempts[1]?.body)
    expect(attempts[0]?.headers['webhook-timestamp']).not.toBe(attempts[1]?.headers['webhook-timestamp'])
    expect(attempts[0]?.headers['webhook-signature']).not.toBe(attempts[1]?.headers['webhook-signature'])
  })
})
