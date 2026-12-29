import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { execFile } from 'node:child_process'
import * as http from 'node:http'
import { lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https'
import { BlockList, isIP } from 'node:net'
import { checkServerIdentity } from 'node:tls'
import { promisify } from 'node:util'
import { dirname, join } from 'node:path'

import type { OAuthConfig } from '../config.js'
import { resolveDshHome } from './token.js'

const AUTH_CODE_TTL_MS = 5 * 60_000
const ACCESS_TOKEN_TTL_MS = 60 * 60_000
const PENDING_AUTH_TTL_MS = 5 * 60_000
const MAX_BODY_BYTES = 16 * 1024
const MAX_CLIENTS = 100
const MAX_ACCESS_TOKENS = 2_000
const MAX_PENDING_AUTHORIZATIONS = 1_000
const MAX_AUTHORIZATION_CODES = 1_000
const MAX_LOGIN_FAILURES = 10
const MAX_LOGIN_FAILURE_IPS = 2_000
const MAX_CLIENT_REGISTRATIONS_PER_IP = 20
const LOGIN_WINDOW_MS = 15 * 60_000

interface OAuthClient {
  readonly clientId: string
  readonly clientName: string
  readonly redirectUris: readonly string[]
  readonly grantTypes: readonly string[]
}

interface PendingAuthorization {
  readonly clientId: string
  readonly redirectUri: string
  readonly challenge: string
  readonly state: string
  readonly resource: string
  readonly expiresAt: number
}

interface AuthorizationCode extends PendingAuthorization {
  readonly expiresAt: number
}

interface AccessToken {
  readonly resource: string
  readonly expiresAt: number
  /** Stable authorization-grant identity across short-lived access-token refreshes. */
  readonly clientId?: string
  readonly grantId?: string
}

interface RefreshToken {
  readonly clientId: string
  /** Distinguishes users/grants that share the same public OAuth client ID. */
  readonly grantId?: string
  readonly resource: string
  readonly expiresAt: number
}

interface ConsumedRefreshToken {
  readonly clientId: string
  readonly grantId: string
  readonly resource: string
  readonly expiresAt: number
  /** Short idempotency window for simultaneous/retried refresh requests. */
  readonly retryUntil?: number
  readonly replacementAccessToken?: string
  readonly replacementRefreshToken?: string
  /** The pre-grantId token store used a client-wide owner; retire it on migration/replay. */
  readonly legacyClientId?: boolean
}

interface RevokedGrant {
  readonly clientId: string
  readonly resource: string
  readonly expiresAt: number
  readonly legacyClientId?: boolean
}

interface PersistedOAuthTokens {
  readonly version: 2
  readonly issuer: string
  readonly resource: string
  readonly accessTokens: readonly (readonly [string, AccessToken])[]
  readonly refreshTokens: readonly (readonly [string, RefreshToken])[]
  readonly consumedRefreshTokens: readonly (readonly [string, ConsumedRefreshToken])[]
  readonly revokedGrants: readonly (readonly [string, RevokedGrant])[]
}

interface LoginFailures {
  count: number
  startedAt: number
}

export interface OAuthServer {
  /** Load persisted client/token state before background event delivery starts. */
  prepare(): Promise<void>
  /** Whether a pathname belongs to this server's reserved OAuth namespace. */
  isReservedPath(pathname: string): boolean
  /** Handle a reserved OAuth path. Returns false only for paths outside that namespace. */
  handle(request: IncomingMessage, response: ServerResponse): Promise<boolean>
  /** Observe settings changes so disabling OAuth revokes issued tokens immediately. */
  syncConfig(): void
  /** Whether OAuth currently replaces the fixed API-key authentication mode. */
  isEnabled(): boolean
  /** Validate an issued access token for this MCP resource. */
  validateAccessToken(token: string | undefined): boolean
  /** Stable opaque principal for a currently valid access token. */
  getAccessTokenPrincipal(token: string | undefined): string | undefined
  /** Recheck a subscription principal against currently valid access tokens. */
  isAccessTokenPrincipalActive(principal: string): boolean
  /** Revoke every token belonging to one grant and synchronously retire its event owner. */
  revokeAccessTokenGrant(principal: string): Promise<boolean>
  /** The RFC 9728 metadata URL advertised in a 401 challenge. */
  challenge(): string
  /** Extra exact paths that must be mounted beside the MCP endpoint. */
  readonly paths: readonly string[]
}

function randomId(bytes = 32): string {
  return randomBytes(bytes).toString('base64url')
}

function oauthGrantPrincipal(grantId: string): string {
  return `oauth-grant:${createHash('sha256').update(`oauth-grant:${grantId}`).digest('hex')}`
}

function oauthLegacyPrincipal(clientId: string): string {
  return `oauth:${createHash('sha256').update(`oauth:${clientId}`).digest('hex')}`
}

function refreshTokenFingerprint(token: string): string {
  // Refresh tokens are 256-bit random values, so an unkeyed SHA-256 digest
  // does not expose a practical offline guessing oracle and survives restarts.
  return createHash('sha256').update(token).digest('hex')
}

function sameSecret(expected: string, presented: string): boolean {
  const left = Buffer.from(expected)
  const right = Buffer.from(presented)
  return left.length > 0 && left.length === right.length && timingSafeEqual(left, right)
}

function json(response: ServerResponse, status: number, value: unknown): void {
  const body = Buffer.from(JSON.stringify(value), 'utf8')
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.byteLength),
    'cache-control': 'no-store',
    pragma: 'no-cache',
    'x-content-type-options': 'nosniff',
  })
  response.end(body)
}

function html(response: ServerResponse, status: number, value: string, formActionOrigin?: string): void {
  const body = Buffer.from(value, 'utf8')
  const formAction = formActionOrigin === undefined ? "'self'" : "'self' " + formActionOrigin
  response.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': String(body.byteLength),
    'cache-control': 'no-store',
    pragma: 'no-cache',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action " + formAction + "; base-uri 'none'; frame-ancestors 'none'",
  })
  response.end(body)
}

function authorizationSuccessPage(response: ServerResponse, callbackUrl: string): void {
  const scriptNonce = randomId(18)
  // Keep the URL out of executable markup syntax even if a registered custom
  // redirect URI contains characters meaningful to an HTML parser.
  const serializedUrl = JSON.stringify(callbackUrl)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026')
  const body = Buffer.from(`<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Authorization successful</title>
<style>body{font:16px system-ui,sans-serif;max-width:34rem;margin:10vh auto;padding:0 1.25rem;color:#222}main{border:1px solid #ddd;border-radius:12px;padding:1.5rem}a{display:inline-block;margin-top:1rem;padding:.7rem 1rem;border-radius:6px;background:#222;color:white;text-decoration:none}</style>
<main><h1>Authorization successful</h1><p>Your MCP client authorization has been approved.</p>
<p>If you are not redirected automatically, continue manually:</p>
<a href="${escapeHtml(callbackUrl)}" rel="noreferrer">Continue to client</a></main>
<script nonce="${scriptNonce}">const callbackUrl = ${serializedUrl}; window.location.replace(callbackUrl);</script>
</html>`, 'utf8')
  response.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': String(body.byteLength),
    'cache-control': 'no-store',
    pragma: 'no-cache',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
    'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${scriptNonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  })
  response.end(body)
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[character]!)
}

async function readBody(request: IncomingMessage): Promise<string | undefined> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk as Uint8Array)
    size += bytes.byteLength
    if (size > MAX_BODY_BYTES) {
      request.resume()
      return undefined
    }
    chunks.push(bytes)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function isLoopback(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  return host === 'localhost' || host === '127.0.0.1' || host === '::1'
}

function validRedirectUri(value: string): boolean {
  if (value.length === 0 || value.length > 2_048 || /[\s\u0000-\u001f]/.test(value)) return false
  try {
    const url = new URL(value)
    if (url.username !== '' || url.password !== '' || url.hash !== '') return false
    if (url.protocol === 'https:') return url.hostname !== ''
    if (url.protocol === 'http:') return isLoopback(url.hostname)
    return url.protocol !== ':' && !['javascript:', 'data:', 'file:', 'vbscript:', 'ftp:', 'mailto:', 'ws:', 'wss:'].includes(url.protocol)
  } catch {
    return false
  }
}

function noMethod(response: ServerResponse, allowed: string): void {
  response.writeHead(405, { allow: allowed, 'cache-control': 'no-store' })
  response.end()
}

function errorPage(message: string): string {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Authorization failed</title><body><main><h1>Authorization failed</h1><p>${escapeHtml(message)}</p></main></body></html>`
}

export type CimdClientResolver = (clientId: string) => Promise<OAuthClient>

/** Safe, structured OAuth lifecycle evidence. Never contains bearer credentials. */
export interface OAuthAuditEvent {
  readonly event: string
  readonly timestamp: string
  readonly requestId?: string
  readonly grantType?: string
  readonly outcome?: string
  readonly reason?: string
  readonly clientId?: string
  readonly grantFingerprint?: string
  readonly resource?: string
  readonly presentedRefreshFingerprint?: string
  readonly issuedAccessFingerprint?: string
  readonly issuedRefreshFingerprint?: string
  readonly accessExpiresAt?: string
  readonly refreshExpiresAt?: string
  readonly remoteAddress?: string
  readonly userAgent?: string
}

interface CimdCacheEntry {
  readonly client?: OAuthClient
  readonly error?: string
  readonly expiresAt: number
}

const CIMD_FETCH_TIMEOUT_MS = 5_000
const CIMD_MAX_DOCUMENT_BYTES = 64 * 1024
const CIMD_CACHE_TTL_MS = 60 * 60_000
const CIMD_NEGATIVE_CACHE_TTL_MS = 60_000
const MAX_CIMD_CACHE_ENTRIES = 4_096
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60_000
const REFRESH_RETRY_GRACE_MS = 10_000
const MAX_REFRESH_TOKENS = 2_000
// Keep every live consumed-token fingerprint; silently evicting one would
// disable replay detection for a still-valid authorization grant.
const MAX_CONSUMED_REFRESH_TOKENS = 10_000
const MAX_REVOKED_GRANTS = 10_000

const blockedCimdAddresses = new BlockList()
const blockedMappedCimdAddresses = new BlockList()
blockedMappedCimdAddresses.addSubnet('::ffff:0:0', 96, 'ipv6')
const blockedCimdNetworks: readonly [string, number, 'ipv4' | 'ipv6'][] = [
  ['0.0.0.0', 8, 'ipv4'], ['10.0.0.0', 8, 'ipv4'], ['100.64.0.0', 10, 'ipv4'],
  ['127.0.0.0', 8, 'ipv4'], ['169.254.0.0', 16, 'ipv4'], ['172.16.0.0', 12, 'ipv4'],
  ['192.0.0.0', 24, 'ipv4'], ['192.0.2.0', 24, 'ipv4'], ['192.88.99.0', 24, 'ipv4'],
  ['192.168.0.0', 16, 'ipv4'], ['198.18.0.0', 15, 'ipv4'], ['198.51.100.0', 24, 'ipv4'],
  ['203.0.113.0', 24, 'ipv4'], ['224.0.0.0', 4, 'ipv4'], ['240.0.0.0', 4, 'ipv4'],
  ['::', 128, 'ipv6'], ['::1', 128, 'ipv6'],
  ['64:ff9b::', 96, 'ipv6'], ['64:ff9b:1::', 48, 'ipv6'], ['100::', 64, 'ipv6'],
  ['2001:db8::', 32, 'ipv6'], ['fc00::', 7, 'ipv6'],
  ['fe80::', 10, 'ipv6'], ['ff00::', 8, 'ipv6'],
]
for (const [network, prefix, family] of blockedCimdNetworks) {
  blockedCimdAddresses.addSubnet(network, prefix, family)
}

export function isPublicCimdAddress(address: string): boolean {
  const family = isIP(address)
  if (family === 0) return false
  // Reject all IPv4-mapped IPv6 spellings rather than let address-family
  // normalization bypass the IPv4 deny list.
  if (family === 6 && blockedMappedCimdAddresses.check(address, 'ipv6')) return false
  return !blockedCimdAddresses.check(address, family === 4 ? 'ipv4' : 'ipv6')
}

function validCimdDocumentUrl(clientId: string): URL {
  if (clientId.length > 2_048) throw new Error('invalid CIMD client_id URL')
  const url = new URL(clientId)
  if (url.protocol !== 'https:' || url.hostname === '' || url.username !== '' || url.password !== ''
    || url.hash !== '' || (url.port !== '' && url.port !== '443')) {
    throw new Error('invalid CIMD client_id URL')
  }
  return url
}

export function validateCimdClientDocument(clientId: string, candidate: unknown): OAuthClient {
  validCimdDocumentUrl(clientId)
  if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) {
    throw new Error('invalid CIMD document')
  }
  const value = candidate as Record<string, unknown>
  if (value.client_id !== clientId) throw new Error('CIMD client_id does not match document URL')
  const redirectUris = value.redirect_uris
  if (!Array.isArray(redirectUris) || redirectUris.length === 0 || redirectUris.length > 20
    || !redirectUris.every((entry) => typeof entry === 'string' && validRedirectUri(entry))) {
    throw new Error('invalid CIMD redirect_uris')
  }
  const legacyAuthMethod = value.token_endpoint_auth_method
  if (legacyAuthMethod !== undefined && typeof legacyAuthMethod !== 'string') {
    throw new Error('invalid CIMD token_endpoint_auth_method')
  }
  const clientAuthMethods = value.token_endpoint_auth_methods_supported
  if (clientAuthMethods === undefined) {
    if (legacyAuthMethod !== undefined && legacyAuthMethod !== 'none') {
      throw new Error('CIMD client does not support the server token endpoint auth method none')
    }
  } else if (!Array.isArray(clientAuthMethods) || !clientAuthMethods.every((method) => typeof method === 'string')
    || !clientAuthMethods.includes('none')) {
    throw new Error('CIMD client and server have no common token endpoint auth method')
  }
  const rawGrantTypes = value.grant_types === undefined ? ['authorization_code'] : value.grant_types
  if (!Array.isArray(rawGrantTypes) || !rawGrantTypes.every((entry) => typeof entry === 'string')) {
    throw new Error('invalid CIMD grant_types')
  }
  const grantTypes = [...new Set(rawGrantTypes.filter((entry): entry is string =>
    entry === 'authorization_code' || entry === 'refresh_token'))]
  if (!grantTypes.includes('authorization_code')) throw new Error('CIMD document has no supported authorization_code grant_type')

  const rawResponseTypes = value.response_types === undefined ? ['code'] : value.response_types
  if (!Array.isArray(rawResponseTypes) || !rawResponseTypes.every((entry) => typeof entry === 'string')) {
    throw new Error('invalid CIMD response_types')
  }
  const responseTypes = [...new Set(rawResponseTypes.filter((entry): entry is string => entry === 'code'))]
  if (responseTypes.length === 0) throw new Error('CIMD document has no supported response_type')

  const clientName = typeof value.client_name === 'string' && value.client_name.trim() !== ''
    ? value.client_name.trim().slice(0, 120)
    : 'CIMD client'
  return { clientId, clientName, redirectUris: redirectUris as string[], grantTypes }
}

const execFileAsync = promisify(execFile)
let cimdProxyEnvironmentPromise: Promise<NodeJS.ProcessEnv> | undefined

async function loadCimdProxyEnvironment(): Promise<NodeJS.ProcessEnv> {
  const environment: NodeJS.ProcessEnv = { ...process.env }
  if (environment.HTTPS_PROXY || environment.https_proxy || environment.ALL_PROXY || environment.all_proxy
    || process.platform !== 'win32') return environment

  try {
    const { stdout } = await execFileAsync('reg.exe', [
      'query',
      'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
    ], { windowsHide: true, timeout: 2_000, maxBuffer: 8 * 1024 })
    if (!/^\s*ProxyEnable\s+REG_DWORD\s+0x1\s*$/im.test(stdout)) return environment
    const proxyServer = /^\s*ProxyServer\s+REG_SZ\s+(.+?)\s*$/im.exec(stdout)?.[1]?.trim()
    if (!proxyServer) return environment

    const entries = proxyServer.split(';').map((entry) => entry.trim()).filter(Boolean)
    const hasSchemes = entries.some((entry) => entry.includes('='))
    const selected = hasSchemes
      ? entries.find((entry) => /^https=/i.test(entry))?.replace(/^https=/i, '')
      : entries[0]
    if (!selected) return environment
    const proxyUrl = /^https?:\/\//i.test(selected) ? selected : `http://${selected}`
    const parsedProxy = new URL(proxyUrl)
    if (parsedProxy.protocol !== 'http:' && parsedProxy.protocol !== 'https:') return environment
    environment.HTTPS_PROXY = proxyUrl

    const proxyOverride = /^\s*ProxyOverride\s+REG_SZ\s+(.+?)\s*$/im.exec(stdout)?.[1]?.trim()
    if (proxyOverride) {
      const existing = environment.NO_PROXY ?? environment.no_proxy ?? ''
      environment.NO_PROXY = [existing, proxyOverride.split(';').filter(Boolean).join(',')].filter(Boolean).join(',')
    }
  } catch {
    // Registry access is best-effort; explicit proxy environment variables still work.
  }
  return environment
}

function getCimdProxyEnvironment(): Promise<NodeJS.ProcessEnv> {
  cimdProxyEnvironmentPromise ??= loadCimdProxyEnvironment()
  return cimdProxyEnvironmentPromise
}

function supportsProxyEnvAgent(): boolean {
  return typeof (http as unknown as { setGlobalProxyFromEnv?: unknown }).setGlobalProxyFromEnv === 'function'
}

export function shouldUseCimdProxy(hostname: string, environment: NodeJS.ProcessEnv): boolean {
  if (!(environment.HTTPS_PROXY || environment.https_proxy || environment.ALL_PROXY || environment.all_proxy)) {
    return false
  }
  const host = hostname.toLowerCase().replace(/\.$/, '')
  const noProxy = environment.NO_PROXY ?? environment.no_proxy ?? ''
  for (const rawEntry of noProxy.split(/[,\s]+/)) {
    if (rawEntry === '') continue
    let pattern = rawEntry.toLowerCase()
    if (pattern === '*') return false
    if (pattern === '<local>') {
      if (!host.includes('.')) return false
      continue
    }
    const colon = pattern.lastIndexOf(':')
    if (colon > 0 && pattern.indexOf(':') === colon && /^\d+$/.test(pattern.slice(colon + 1))) {
      if (pattern.slice(colon + 1) !== '443') continue
      pattern = pattern.slice(0, colon)
    }
    if (pattern.endsWith('.*') && host.startsWith(pattern.slice(0, -1))) return false
    const suffix = pattern.replace(/^\*\./, '').replace(/^\./, '')
    if (host === suffix || host.endsWith('.' + suffix)) return false
  }
  return true
}

async function fetchCimdDocument(clientId: string): Promise<OAuthClient> {
  const url = validCimdDocumentUrl(clientId)
  const hostname = url.hostname.replaceAll('[', '').replaceAll(']', '')
  const addresses = await lookup(hostname, { all: true, verbatim: true })
  // Some resolvers return a special-use AAAA alongside a valid public A record.
  // Never connect to a non-public result, but do not reject the usable public ones.
  const publicAddresses = addresses.filter(({ address }) => isPublicCimdAddress(address))
  if (publicAddresses.length === 0) throw new Error('CIMD host has no public IP address')
  const proxyEnvironment = await getCimdProxyEnvironment()
  const useProxy = supportsProxyEnvAgent() && shouldUseCimdProxy(hostname, proxyEnvironment)
  // A configured proxy resolves the hostname itself. Require every locally
  // resolved address to be public before delegating that lookup to the proxy.
  if (useProxy && publicAddresses.length !== addresses.length) {
    throw new Error('CIMD host has a non-public DNS result while using a proxy')
  }
  const address = publicAddresses[0]!
  const targetHostname = useProxy ? hostname : address.address
  const targetFamily = useProxy ? undefined : address.family
  const proxyAgentEnvironment = { ...proxyEnvironment, NO_PROXY: '', no_proxy: '' }
  const agent = useProxy
    ? new HttpsAgent({ proxyEnv: proxyAgentEnvironment } as ConstructorParameters<typeof HttpsAgent>[0])
    : new HttpsAgent()
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(new Error('CIMD fetch timed out')), CIMD_FETCH_TIMEOUT_MS)
  let body: Buffer
  try {
    body = await new Promise<Buffer>((resolve, reject) => {
      const request = httpsRequest({
        hostname: targetHostname,
        family: targetFamily,
        port: 443,
        method: 'GET',
        path: `${url.pathname}${url.search}`,
        servername: isIP(hostname) === 0 ? hostname : undefined,
        headers: { host: url.host, accept: 'application/json' },
        rejectUnauthorized: true,
        checkServerIdentity: (_hostname, certificate) => checkServerIdentity(hostname, certificate),
        agent,
        signal: controller.signal,
      }, (response) => {
        if (response.statusCode !== 200) {
          response.resume()
          reject(new Error(`CIMD fetch returned HTTP ${response.statusCode ?? 'unknown'}`))
          return
        }
        const chunks: Buffer[] = []
        let size = 0
        response.on('data', (chunk: Buffer | string) => {
          const bytes = Buffer.from(chunk)
          size += bytes.byteLength
          if (size > CIMD_MAX_DOCUMENT_BYTES) {
            request.destroy(new Error('CIMD document exceeds the size limit'))
            return
          }
          chunks.push(bytes)
        })
        response.once('end', () => resolve(Buffer.concat(chunks)))
        response.once('error', reject)
      })
      request.once('error', reject)
      request.end()
    })  } finally {
    clearTimeout(timeout)
    agent.destroy()
  }
  let document: unknown
  try {
    document = JSON.parse(body.toString('utf8'))
  } catch {
    throw new Error('CIMD document is not valid JSON')
  }
  return validateCimdClientDocument(clientId, document)
}

const cimdCache = new Map<string, CimdCacheEntry>()
const cimdInflight = new Map<string, Promise<OAuthClient>>()

export async function resolveCimdClientDocument(clientId: string): Promise<OAuthClient> {
  const now = Date.now()
  const cached = cimdCache.get(clientId)
  if (cached !== undefined && cached.expiresAt > now) {
    if (cached.client !== undefined) return cached.client
    throw new Error(cached.error ?? 'CIMD resolution failed')
  }
  const inflight = cimdInflight.get(clientId)
  if (inflight !== undefined) return await inflight

  const pending = fetchCimdDocument(clientId)
  cimdInflight.set(clientId, pending)
  try {
    const client = await pending
    cimdCache.set(clientId, { client, expiresAt: Date.now() + CIMD_CACHE_TTL_MS })
    return client
  } catch (error) {
    cimdCache.set(clientId, {
      error: error instanceof Error ? error.message : 'CIMD resolution failed',
      expiresAt: Date.now() + CIMD_NEGATIVE_CACHE_TTL_MS,
    })
    throw error
  } finally {
    cimdInflight.delete(clientId)
    while (cimdCache.size > MAX_CIMD_CACHE_ENTRIES) {
      const oldest = cimdCache.keys().next().value as string | undefined
      if (oldest === undefined) break
      cimdCache.delete(oldest)
    }
  }
}

/**
 * A deliberately small, single-operator OAuth 2.1 authorization server for the
 * MCP endpoint. Client registrations and issued tokens are persisted locally so
 * routine DSH restarts do not require operators to authorize again.
 *
 * The operator authenticates on the consent page with a dedicated OAuth admin
 * password. MCP endpoint authentication is handled separately by the HTTP layer.
 */
export function createOAuthServer(input: {
  readonly getConfig: () => { readonly oauth: OAuthConfig; readonly http: { readonly path: string } }
  readonly getOperatorPassword: () => string
  /** Override the DSH_HOME client registry path in tests or embedded hosts. */
  readonly clientStorePath?: string
  /** Override the DSH_HOME token registry path in tests or embedded hosts. */
  readonly tokenStorePath?: string
  readonly onPersistenceError?: (error: unknown) => void
  /** Structured lifecycle evidence; implementations must never log token values. */
  readonly onAuditEvent?: (event: OAuthAuditEvent) => void
  /** Called after a grant revocation is durably persisted. */
  readonly onGrantRevoked?: (principal: string) => Promise<void> | void
  /** Override CIMD resolution in tests or embedded hosts. */
  readonly resolveCimdClient?: CimdClientResolver
}): OAuthServer {
  const clients = new Map<string, OAuthClient>()
  const clientStoreFile = input.clientStorePath ?? join(resolveDshHome(), 'dsh-mcp-server-pro', 'oauth-clients.json')
  const tokenStoreFile = input.tokenStorePath ?? join(resolveDshHome(), 'dsh-mcp-server-pro', 'oauth-tokens.json')
  const revocationBarrierFile = `${tokenStoreFile}.revocation-barrier`
  const pending = new Map<string, PendingAuthorization>()
  const codes = new Map<string, AuthorizationCode>()
  const accessTokens = new Map<string, AccessToken>()
  const refreshTokens = new Map<string, RefreshToken>()
  const consumedRefreshTokens = new Map<string, ConsumedRefreshToken>()
  const revokedGrants = new Map<string, RevokedGrant>()
  const loginFailures = new Map<string, LoginFailures>()
  const registrationAttempts = new Map<string, LoginFailures>()
  let lastIdentity = ''
  let wasEnabled = false
  let persistTail: Promise<void> = Promise.resolve()
  let tokenMutationTail: Promise<void> = Promise.resolve()
  const withTokenMutation = async <T>(operation: () => Promise<T>): Promise<T> => {
    const previous = tokenMutationTail
    let release!: () => void
    tokenMutationTail = new Promise<void>((resolve) => { release = resolve })
    await previous
    try { return await operation() } finally { release() }
  }
  let tokensReady: Promise<void> | undefined
  let tokensNeedPersistence = false
  const audit = (event: Omit<OAuthAuditEvent, 'timestamp'>): void => {
    try { input.onAuditEvent?.({ ...event, timestamp: new Date().toISOString() }) } catch { /* diagnostics must not break OAuth */ }
  }
  const auditFingerprint = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 20)

  const clientsReady = (async (): Promise<void> => {
    try {
      const metadata = await lstat(clientStoreFile)
      if (!metadata.isFile() || metadata.isSymbolicLink()) throw new Error('OAuth client registry is not a regular file')
      const parsed: unknown = JSON.parse(await readFile(clientStoreFile, 'utf8'))
      if (!Array.isArray(parsed)) throw new Error('OAuth client registry has an invalid shape')
      for (const candidate of parsed) {
        if (typeof candidate !== 'object' || candidate === null) continue
        const value = candidate as Record<string, unknown>
        const grantTypes = value.grantTypes === undefined ? ['authorization_code'] : value.grantTypes
        if (typeof value.clientId !== 'string' || !/^[A-Za-z0-9_-]{20,}$/.test(value.clientId)
          || typeof value.clientName !== 'string' || !Array.isArray(value.redirectUris)
          || value.redirectUris.length === 0 || !value.redirectUris.every((uri) => typeof uri === 'string' && validRedirectUri(uri))
          || !Array.isArray(grantTypes) || grantTypes.length === 0
          || !grantTypes.every((grant) => grant === 'authorization_code' || grant === 'refresh_token')) continue
        clients.set(value.clientId, {
          clientId: value.clientId,
          clientName: value.clientName.slice(0, 120),
          redirectUris: value.redirectUris as string[],
          grantTypes: grantTypes as string[],
        })
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') input.onPersistenceError?.(error)
    }
  })()

  const resolveClient = async (clientId: string): Promise<OAuthClient | undefined> => {
    const registered = clients.get(clientId)
    if (registered !== undefined) return registered
    if (!clientId.toLowerCase().startsWith('https://')) return undefined
    try {
      const resolver = input.resolveCimdClient ?? resolveCimdClientDocument
      const resolved = await resolver(clientId)
      return resolved.clientId === clientId ? resolved : undefined
    } catch {
      return undefined
    }
  }

  const persistClients = (): Promise<void> => {
    const snapshot = JSON.stringify([...clients.values()], null, 2)
    const next = persistTail.then(async () => {
      const directory = dirname(clientStoreFile)
      await mkdir(directory, { recursive: true, mode: 0o700 })
      try {
        const existing = await lstat(clientStoreFile)
        if (!existing.isFile() || existing.isSymbolicLink()) throw new Error('Refusing to replace a non-regular OAuth client registry')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      const temporary = `${clientStoreFile}.${randomId(8)}.tmp`
      await writeFile(temporary, `${snapshot}\n`, { flag: 'wx', mode: 0o600 })
      try {
        await rename(temporary, clientStoreFile)
      } catch (error) {
        await unlink(temporary).catch(() => undefined)
        throw error
      }
    })
    persistTail = next.catch(() => undefined)
    return next
  }

  const ensureTokensReady = (): Promise<void> => {
    if (tokensReady !== undefined) return tokensReady
    tokensReady = (async () => {
      try {
        // Refresh-token records refer to registered OAuth clients. The token
        // endpoint can be reached before the general request handler's startup
        // preparation, so restoration itself must wait for the client registry.
        await clientsReady
        try {
          const barrier = await lstat(revocationBarrierFile)
          if (!barrier.isFile() || barrier.isSymbolicLink()) throw new Error('OAuth revocation barrier is not a regular file')
          // A crash may have happened after the barrier was written but before
          // the token snapshot was committed. Fail closed by clearing all OAuth
          // tokens before accepting any request; a global reauthorization is
          // safer than accidentally reviving a revoked grant.
          accessTokens.clear()
          refreshTokens.clear()
          consumedRefreshTokens.clear()
          revokedGrants.clear()
          await persistTokens()
          await unlink(revocationBarrierFile)
          return
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
        const metadata = await lstat(tokenStoreFile)
        if (!metadata.isFile() || metadata.isSymbolicLink()) throw new Error('OAuth token registry is not a regular file')
        const parsed: unknown = JSON.parse(await readFile(tokenStoreFile, 'utf8'))
        if (typeof parsed !== 'object' || parsed === null) throw new Error('OAuth token registry has an invalid shape')
        const value = parsed as Record<string, unknown>
        const current = identity()
        if (!current.enabled) return
        if (value.version !== 1 && value.version !== 2) throw new Error('OAuth token registry has an unsupported version')
        if (!Array.isArray(value.accessTokens) || !Array.isArray(value.refreshTokens)) {
          throw new Error('OAuth token registry has an invalid shape')
        }
        if (value.version === 2) {
          if (!Array.isArray(value.consumedRefreshTokens) || value.consumedRefreshTokens.length > MAX_CONSUMED_REFRESH_TOKENS
            || !Array.isArray(value.revokedGrants) || value.revokedGrants.length > MAX_REVOKED_GRANTS) {
            throw new Error('OAuth token registry has invalid version 2 revocation state')
          }
          for (const entry of value.consumedRefreshTokens) {
            if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string'
              || !/^[a-f0-9]{64}$/.test(entry[0]) || typeof entry[1] !== 'object' || entry[1] === null) {
              throw new Error('OAuth token registry has an invalid consumed refresh token record')
            }
            const token = entry[1] as Record<string, unknown>
            if (typeof token.clientId !== 'string' || token.clientId.length === 0
              || typeof token.grantId !== 'string' || token.grantId.length === 0
              || typeof token.resource !== 'string' || token.resource.length === 0
              || typeof token.expiresAt !== 'number' || !Number.isFinite(token.expiresAt)
              || (token.legacyClientId !== undefined && typeof token.legacyClientId !== 'boolean')) {
              throw new Error('OAuth token registry has an invalid consumed refresh token record')
            }
            const hasRetryState = token.retryUntil !== undefined || token.replacementAccessToken !== undefined
              || token.replacementRefreshToken !== undefined
            if (hasRetryState && (typeof token.retryUntil !== 'number' || !Number.isFinite(token.retryUntil)
              || typeof token.replacementAccessToken !== 'string' || !/^[A-Za-z0-9_-]{40,}$/.test(token.replacementAccessToken)
              || typeof token.replacementRefreshToken !== 'string' || !/^[A-Za-z0-9_-]{40,}$/.test(token.replacementRefreshToken))) {
              throw new Error('OAuth token registry has an invalid consumed refresh retry record')
            }
            if (token.expiresAt > Date.now()) {
              consumedRefreshTokens.set(entry[0], {
                clientId: token.clientId,
                grantId: token.grantId,
                resource: token.resource,
                expiresAt: token.expiresAt,
                ...(hasRetryState ? {
                  retryUntil: token.retryUntil as number,
                  replacementAccessToken: token.replacementAccessToken as string,
                  replacementRefreshToken: token.replacementRefreshToken as string,
                } : {}),
                ...(token.legacyClientId === true ? { legacyClientId: true } : {}),
              })
            }
          }
          for (const entry of value.revokedGrants) {
            if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string'
              || entry[0].length === 0 || typeof entry[1] !== 'object' || entry[1] === null) {
              throw new Error('OAuth token registry has an invalid revoked grant record')
            }
            const grant = entry[1] as Record<string, unknown>
            if (typeof grant.clientId !== 'string' || grant.clientId.length === 0
              || typeof grant.resource !== 'string' || grant.resource.length === 0
              || typeof grant.expiresAt !== 'number' || !Number.isFinite(grant.expiresAt)
              || (grant.legacyClientId !== undefined && typeof grant.legacyClientId !== 'boolean')) {
              throw new Error('OAuth token registry has an invalid revoked grant record')
            }
            if (grant.expiresAt > Date.now()) {
              revokedGrants.set(entry[0], {
                clientId: grant.clientId,
                resource: grant.resource,
                expiresAt: grant.expiresAt,
                ...(grant.legacyClientId === true ? { legacyClientId: true } : {}),
              })
            }
          }
        }
        for (const entry of value.accessTokens) {
          if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string'
            || !/^[A-Za-z0-9_-]{40,}$/.test(entry[0]) || typeof entry[1] !== 'object' || entry[1] === null) continue
          const token = entry[1] as Record<string, unknown>
          if (typeof token.resource === 'string' && token.resource.length > 0
            && typeof token.expiresAt === 'number' && token.expiresAt > Date.now()
            && (typeof token.grantId !== 'string' || !revokedGrants.has(token.grantId))) {
            accessTokens.set(entry[0], {
              resource: token.resource,
              expiresAt: token.expiresAt,
              ...(typeof token.clientId === 'string' ? { clientId: token.clientId } : {}),
              ...(typeof token.grantId === 'string' ? { grantId: token.grantId } : {}),
            })
          }
        }
        for (const entry of value.refreshTokens) {
          if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string'
            || !/^[A-Za-z0-9_-]{40,}$/.test(entry[0]) || typeof entry[1] !== 'object' || entry[1] === null) continue
          const token = entry[1] as Record<string, unknown>
          if (typeof token.clientId === 'string' && clients.has(token.clientId)
            && typeof token.resource === 'string' && token.resource.length > 0
            && typeof token.expiresAt === 'number' && token.expiresAt > Date.now()
            && (typeof token.grantId !== 'string' || !revokedGrants.has(token.grantId))) {
            refreshTokens.set(entry[0], {
              clientId: token.clientId,
              ...(typeof token.grantId === 'string' ? { grantId: token.grantId } : {}),
              resource: token.resource,
              expiresAt: token.expiresAt,
            })
          }
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          accessTokens.clear()
          refreshTokens.clear()
          consumedRefreshTokens.clear()
          revokedGrants.clear()
          input.onPersistenceError?.(error)
          throw error
        }
      }
    })()
    return tokensReady
  }

  const persistTokens = (): Promise<void> => {
    const next = persistTail.then(async () => {
      // Capture state only after this write reaches the head of the queue. A
      // snapshot made before queueing can otherwise overwrite a newer revoke.
      const current = identity()
      const snapshot: PersistedOAuthTokens = {
        version: 2,
        issuer: current.issuer,
        resource: current.resource,
        accessTokens: [...accessTokens.entries()],
        refreshTokens: [...refreshTokens.entries()],
        consumedRefreshTokens: [...consumedRefreshTokens.entries()],
        revokedGrants: [...revokedGrants.entries()],
      }
      const directory = dirname(tokenStoreFile)
      await mkdir(directory, { recursive: true, mode: 0o700 })
      try {
        const existing = await lstat(tokenStoreFile)
        if (!existing.isFile() || existing.isSymbolicLink()) throw new Error('Refusing to replace a non-regular OAuth token registry')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      const temporary = `${tokenStoreFile}.${randomId(8)}.tmp`
      await writeFile(temporary, `${JSON.stringify(snapshot, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
      try {
        await rename(temporary, tokenStoreFile)
      } catch (error) {
        await unlink(temporary).catch(() => undefined)
        throw error
      }
    })
    persistTail = next.catch(() => undefined)
    return next
  }

  const writeRevocationBarrier = async (): Promise<void> => {
    const directory = dirname(revocationBarrierFile)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    try {
      const existing = await lstat(revocationBarrierFile)
      if (!existing.isFile() || existing.isSymbolicLink()) throw new Error('OAuth revocation barrier is not a regular file')
      return
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const temporary = `${revocationBarrierFile}.${randomId(8)}.tmp`
    await writeFile(temporary, '{"version":1,"action":"clear-oauth-token-store-on-restart"}\n', { flag: 'wx', mode: 0o600 })
    try {
      await rename(temporary, revocationBarrierFile)
    } catch (error) {
      await unlink(temporary).catch(() => undefined)
      throw error
    }
  }

  const clearRevocationBarrier = async (): Promise<void> => {
    try { await unlink(revocationBarrierFile) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }

  const revokeGrantId = async (grantId: string, details: { clientId: string; resource: string; expiresAt: number; legacyClientId?: boolean; reason?: string }): Promise<boolean> => {
    const now = Date.now()
    if (revokedGrants.has(grantId)) {
      try {
        await persistTokens()
        await clearRevocationBarrier()
        await input.onGrantRevoked?.(oauthGrantPrincipal(grantId))
        if (details.legacyClientId) await input.onGrantRevoked?.(oauthLegacyPrincipal(details.clientId))
        return true
      } catch (error) {
        input.onPersistenceError?.(error)
        return false
      }
    }
    cleanup(now)
    try { await writeRevocationBarrier() } catch (error) {
      input.onPersistenceError?.(error)
      return false
    }
    while (revokedGrants.size >= MAX_REVOKED_GRANTS) {
      // Revoked grants have already had every access/refresh token removed and
      // persisted. Their tombstones can be compacted without reviving a token.
      const oldest = revokedGrants.keys().next().value as string | undefined
      if (oldest === undefined) break
      revokedGrants.delete(oldest)
    }
    revokedGrants.set(grantId, {
      clientId: details.clientId,
      resource: details.resource,
      expiresAt: Math.max(details.expiresAt, now + REFRESH_TOKEN_TTL_MS),
      ...(details.legacyClientId ? { legacyClientId: true } : {}),
    })
    for (const [token, entry] of accessTokens) {
      if (entry.grantId === grantId || (details.legacyClientId && entry.grantId === undefined
        && entry.clientId === details.clientId && entry.resource === details.resource)) accessTokens.delete(token)
    }
    for (const [token, entry] of refreshTokens) {
      if (entry.grantId === grantId || (details.legacyClientId && entry.grantId === undefined
        && entry.clientId === details.clientId && entry.resource === details.resource)) refreshTokens.delete(token)
    }
    try {
      await persistTokens()
      await clearRevocationBarrier()
    } catch (error) {
      // Keep the process fail-closed even if durable storage is temporarily unavailable.
      input.onPersistenceError?.(error)
      return false
    }
    audit({
      event: 'grant_revoked',
      outcome: 'success',
      reason: details.reason ?? 'explicit_revocation',
      clientId: details.clientId,
      grantFingerprint: auditFingerprint(grantId),
      resource: details.resource,
    })
    try { await input.onGrantRevoked?.(oauthGrantPrincipal(grantId)) } catch (error) {
      input.onPersistenceError?.(error)
      return false
    }
    if (details.legacyClientId) {
      try { await input.onGrantRevoked?.(oauthLegacyPrincipal(details.clientId)) } catch (error) {
        input.onPersistenceError?.(error)
        return false
      }
    }
    return true
  }

  const revokeLegacyClient = async (clientId: string, resource: string): Promise<boolean> => {
    const hasLegacyTokens = [...accessTokens.values()].some((entry) => entry.grantId === undefined
      && entry.clientId === clientId && entry.resource === resource)
      || [...refreshTokens.values()].some((entry) => entry.grantId === undefined
        && entry.clientId === clientId && entry.resource === resource)
    if (!hasLegacyTokens) return true
    try { await writeRevocationBarrier() } catch (error) {
      input.onPersistenceError?.(error)
      return false
    }
    for (const [token, entry] of accessTokens) {
      if (entry.grantId === undefined && entry.clientId === clientId && entry.resource === resource) {
        accessTokens.delete(token)
      }
    }
    for (const [token, entry] of refreshTokens) {
      if (entry.grantId === undefined && entry.clientId === clientId && entry.resource === resource) {
        refreshTokens.delete(token)
      }
    }
    try {
      await persistTokens()
      await clearRevocationBarrier()
      await input.onGrantRevoked?.(oauthLegacyPrincipal(clientId))
      return true
    } catch (error) {
      input.onPersistenceError?.(error)
      return false
    }
  }

  const identity = (): { enabled: boolean; issuer: string; resource: string } => {
    const config = input.getConfig()
    const rawIssuer = config.oauth.issuer.replace(/\/$/, '')
    let issuer = rawIssuer
    if (rawIssuer !== '') {
      try { issuer = new URL(rawIssuer).origin } catch { /* Config validation reports invalid enabled issuers. */ }
    }
    return { enabled: config.oauth.enabled, issuer, resource: `${issuer}${config.http.path}` }
  }

  const syncState = (): ReturnType<typeof identity> => {
    const current = identity()
    const currentIdentity = `${current.issuer}| ${current.resource}`
    if ((wasEnabled && !current.enabled) || (lastIdentity !== '' && currentIdentity !== lastIdentity)) {
      pending.clear()
      codes.clear()
      accessTokens.clear()
      refreshTokens.clear()
      consumedRefreshTokens.clear()
      revokedGrants.clear()
      loginFailures.clear()
      tokensNeedPersistence = true
    }
    wasEnabled = current.enabled
    lastIdentity = currentIdentity
    return current
  }

  const basePaths = [
    '/.well-known/oauth-protected-resource',
    '/.well-known/oauth-authorization-server',
    '/oauth/register',
    '/oauth/authorize',
    '/oauth/token',
    '/oauth/revoke',
  ] as const

  const paths = (): string[] => {
    const current = syncState()
    if (!current.enabled) return []
    const resourceMetadataPath = `/.well-known/oauth-protected-resource${input.getConfig().http.path}`
    return [...basePaths, resourceMetadataPath].filter((path, index, all) => all.indexOf(path) === index)
  }

  const isReservedPath = (pathname: string): boolean => {
    if (basePaths.includes(pathname as (typeof basePaths)[number])) return true
    return pathname.startsWith('/.well-known/oauth-protected-resource/')
      || pathname.startsWith('/oauth/')
  }

  const resourceMetadata = (issuer: string, resource: string): Record<string, unknown> => ({
    resource,
    authorization_servers: [issuer],
    bearer_methods_supported: ['header'],
    scopes_supported: [],
  })

  const authorizationMetadata = (issuer: string): Record<string, unknown> => ({
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    registration_endpoint: `${issuer}/oauth/register`,
    revocation_endpoint: `${issuer}/oauth/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none'],
    revocation_endpoint_auth_methods_supported: ['none'],
    code_challenge_methods_supported: ['S256'],
    authorization_response_iss_parameter_supported: true,
    client_id_metadata_document_supported: true,
  })

  const cleanup = (now: number): void => {
    for (const [key, value] of pending) if (value.expiresAt <= now) pending.delete(key)
    for (const [key, value] of codes) if (value.expiresAt <= now) codes.delete(key)
    for (const [key, value] of accessTokens) if (value.expiresAt <= now) accessTokens.delete(key)
    for (const [key, value] of refreshTokens) if (value.expiresAt <= now) refreshTokens.delete(key)
    for (const [key, value] of consumedRefreshTokens) {
      if (value.expiresAt <= now) {
        consumedRefreshTokens.delete(key)
      } else if (value.retryUntil !== undefined && value.retryUntil <= now) {
        consumedRefreshTokens.set(key, {
          clientId: value.clientId,
          grantId: value.grantId,
          resource: value.resource,
          expiresAt: value.expiresAt,
          ...(value.legacyClientId === true ? { legacyClientId: true } : {}),
        })
      }
    }
    for (const [key, value] of revokedGrants) if (value.expiresAt <= now) revokedGrants.delete(key)
    for (const [key, value] of loginFailures) {
      if (now - value.startedAt >= LOGIN_WINDOW_MS) loginFailures.delete(key)
    }
    for (const [key, value] of registrationAttempts) {
      if (now - value.startedAt >= LOGIN_WINDOW_MS) registrationAttempts.delete(key)
    }
    while (pending.size > MAX_PENDING_AUTHORIZATIONS) {
      const oldest = pending.keys().next().value as string | undefined
      if (oldest === undefined) break
      pending.delete(oldest)
    }
    while (codes.size > MAX_AUTHORIZATION_CODES) {
      const oldest = codes.keys().next().value as string | undefined
      if (oldest === undefined) break
      codes.delete(oldest)
    }
    while (loginFailures.size > MAX_LOGIN_FAILURE_IPS) {
      const oldest = loginFailures.keys().next().value as string | undefined
      if (oldest === undefined) break
      loginFailures.delete(oldest)
    }
    while (registrationAttempts.size > MAX_LOGIN_FAILURE_IPS) {
      const oldest = registrationAttempts.keys().next().value as string | undefined
      if (oldest === undefined) break
      registrationAttempts.delete(oldest)
    }
    while (clients.size > MAX_CLIENTS) {
      const oldest = clients.keys().next().value as string | undefined
      if (oldest === undefined) break
      clients.delete(oldest)
    }
    while (accessTokens.size > MAX_ACCESS_TOKENS) {
      const oldest = accessTokens.keys().next().value as string | undefined
      if (oldest === undefined) break
      accessTokens.delete(oldest)
    }
    while (refreshTokens.size > MAX_REFRESH_TOKENS) {
      const oldest = refreshTokens.keys().next().value as string | undefined
      if (oldest === undefined) break
      refreshTokens.delete(oldest)
    }
  }

  const issueClient = (body: unknown): OAuthClient => {
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      throw new Error('invalid_client_metadata')
    }
    const value = body as Record<string, unknown>
    const redirectUris = value.redirect_uris
    if (!Array.isArray(redirectUris) || redirectUris.length === 0 || redirectUris.length > 20
      || !redirectUris.every((entry) => typeof entry === 'string' && validRedirectUri(entry))) {
      throw new Error('invalid_redirect_uri')
    }
    const grantTypes = value.grant_types === undefined ? ['authorization_code'] : value.grant_types
    if (!Array.isArray(grantTypes) || grantTypes.length === 0 || grantTypes.length > 2
      || !grantTypes.includes('authorization_code')
      || !grantTypes.every((grant) => grant === 'authorization_code' || grant === 'refresh_token')
      || new Set(grantTypes).size !== grantTypes.length) {
      throw new Error('invalid_client_metadata')
    }
    if (value.response_types !== undefined
      && (!Array.isArray(value.response_types) || value.response_types.length !== 1 || value.response_types[0] !== 'code')) {
      throw new Error('invalid_client_metadata')
    }
    if (value.token_endpoint_auth_method !== undefined && value.token_endpoint_auth_method !== 'none') {
      throw new Error('invalid_client_metadata')
    }
    const clientId = randomId(24)
    const clientName = typeof value.client_name === 'string' && value.client_name.trim() !== ''
      ? value.client_name.trim().slice(0, 120)
      : 'MCP client'
    const client = { clientId, clientName, redirectUris: redirectUris as string[], grantTypes: grantTypes as string[] }
    clients.set(clientId, client)
    cleanup(Date.now())
    return client
  }

  const handleRegister = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (request.method !== 'POST') return noMethod(response, 'POST')
    const address = request.socket.remoteAddress ?? 'unknown'
    const now = Date.now()
    const previous = registrationAttempts.get(address)
    if (previous !== undefined && now - previous.startedAt < LOGIN_WINDOW_MS
      && previous.count >= MAX_CLIENT_REGISTRATIONS_PER_IP) {
      return json(response, 429, { error: 'slow_down' })
    }
    const attempts = previous !== undefined && now - previous.startedAt < LOGIN_WINDOW_MS
      ? previous
      : { count: 0, startedAt: now }
    attempts.count += 1
    registrationAttempts.set(address, attempts)
    cleanup(now)
    const body = await readBody(request)
    if (body === undefined) return json(response, 413, { error: 'invalid_client_metadata' })
    try {
      const value: unknown = JSON.parse(body)
      const client = issueClient(value)
      try {
        await clientsReady
        await persistClients()
      } catch (error) {
        clients.delete(client.clientId)
        input.onPersistenceError?.(error)
        return json(response, 503, { error: 'temporarily_unavailable' })
      }
      json(response, 201, {
        client_id: client.clientId,
        client_name: client.clientName,
        redirect_uris: client.redirectUris,
        grant_types: client.grantTypes,
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      })
    } catch (error) {
      json(response, 400, { error: error instanceof Error ? error.message : 'invalid_client_metadata' })
    }
  }

  const handleAuthorize = async (request: IncomingMessage, response: ServerResponse, issuer: string, resource: string): Promise<void> => {
    const url = new URL(request.url ?? '/', issuer)
    if (request.method === 'GET') {
      const clientId = url.searchParams.get('client_id') ?? ''
      const redirectUri = url.searchParams.get('redirect_uri') ?? ''
      const state = url.searchParams.get('state') ?? ''
      const challenge = url.searchParams.get('code_challenge') ?? ''
      const method = url.searchParams.get('code_challenge_method')
      const requestedResource = url.searchParams.get('resource') ?? ''
      const client = await resolveClient(clientId)
      if (url.searchParams.get('response_type') !== 'code' || client === undefined
        || !client.grantTypes.includes('authorization_code')
        || !client.redirectUris.includes(redirectUri) || state.length === 0 || state.length > 1_024
        || method !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(challenge)
        || requestedResource !== resource) {
        return html(response, 400, errorPage('The authorization request is invalid or has expired.'))
      }
      const nonce = randomId(24)
      cleanup(Date.now())
      pending.set(nonce, {
        clientId,
        redirectUri,
        challenge,
        state,
        resource,
        expiresAt: Date.now() + PENDING_AUTH_TTL_MS,
      })
      cleanup(Date.now())
      return html(response, 200, `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Authorize MCP access</title>
<style>body{font:16px system-ui,sans-serif;max-width:34rem;margin:10vh auto;padding:0 1.25rem;color:#222}main{border:1px solid #ddd;border-radius:12px;padding:1.5rem}label{display:block;margin:1rem 0 .4rem}input[type=password]{box-sizing:border-box;width:100%;padding:.7rem;border:1px solid #999;border-radius:6px}button{padding:.7rem 1rem;border:0;border-radius:6px;background:#222;color:white;cursor:pointer}small{color:#555}</style>
<main><h1>Authorize MCP access</h1><p><strong>${escapeHtml(client.clientName)}</strong> requests access to this DSH MCP endpoint.</p>
<p><small>Resource: ${escapeHtml(resource)}</small></p>
<p><small>Redirect URI: ${escapeHtml(redirectUri)}</small></p>
<form method="post" action="/oauth/authorize">
<input type="hidden" name="nonce" value="${escapeHtml(nonce)}">
<label for="password">OAuth administrator password</label><input id="password" name="password" type="password" autocomplete="current-password" required>
<p><label><input type="checkbox" name="consent" value="yes" required> I approve this client accessing the MCP tools available to this endpoint.</label></p>
<button type="submit">Authorize</button></form></main></html>`, new URL(issuer).origin)
    }
    if (request.method !== 'POST') return noMethod(response, 'GET, POST')
    const origin = request.headers.origin
    if (origin === undefined || origin !== new URL(issuer).origin) {
      return html(response, 403, errorPage('The request origin could not be verified.'))
    }
    const body = await readBody(request)
    if (body === undefined) return html(response, 413, errorPage('The request was too large.'))
    const form = new URLSearchParams(body)
    const nonce = form.get('nonce') ?? ''
    const authorization = pending.get(nonce)
    if (authorization === undefined || authorization.expiresAt <= Date.now()) {
      return html(response, 400, errorPage('This authorization request has expired. Start again from your MCP client.'))
    }
    const address = request.socket.remoteAddress ?? 'unknown'
    const now = Date.now()
    const failures = loginFailures.get(address)
    if (failures !== undefined && now - failures.startedAt < LOGIN_WINDOW_MS && failures.count >= MAX_LOGIN_FAILURES) {
      return html(response, 429, errorPage('Too many failed attempts. Wait 15 minutes and try again.'))
    }
    if (form.get('consent') !== 'yes' || !sameSecret(input.getOperatorPassword(), form.get('password') ?? '')) {
      const current = failures !== undefined && now - failures.startedAt < LOGIN_WINDOW_MS
        ? failures
        : { count: 0, startedAt: now }
      current.count += 1
      loginFailures.set(address, current)
      cleanup(now)
      return html(response, 401, errorPage('The token was not accepted or consent was not granted.'))
    }
    loginFailures.delete(address)
    // Keep the consent transaction available after a rejected password/consent
    // attempt so the operator can correct the input without restarting OAuth.
    // Consume it only after credentials have been accepted, before async work.
    pending.delete(nonce)
    const client = await resolveClient(authorization.clientId)
    if (client === undefined || !client.redirectUris.includes(authorization.redirectUri)) {
      return html(response, 400, errorPage('The client registration is no longer available.'))
    }
    const code = randomId()
    codes.set(code, { ...authorization, expiresAt: now + AUTH_CODE_TTL_MS })
    cleanup(now)
    const redirect = new URL(authorization.redirectUri)
    redirect.searchParams.set('code', code)
    redirect.searchParams.set('state', authorization.state)
    redirect.searchParams.set('iss', issuer)
    authorizationSuccessPage(response, redirect.toString())
  }

  const handleToken = async (request: IncomingMessage, response: ServerResponse, resource: string): Promise<void> => {
    await ensureTokensReady()
    if (request.method !== 'POST') return noMethod(response, 'POST')
    const body = await readBody(request)
    if (body === undefined) return json(response, 413, { error: 'invalid_request' })
    const form = new URLSearchParams(body)
    const grantType = form.get('grant_type') ?? ''
    if (grantType !== 'authorization_code' && grantType !== 'refresh_token') {
      return json(response, 400, { error: 'unsupported_grant_type' })
    }
    const clientId = form.get('client_id') ?? ''
    const client = await resolveClient(clientId)
    if (client === undefined) return json(response, 400, { error: 'invalid_client' })
    const requestId = randomId(12)
    const requestContext = {
      requestId,
      grantType,
      clientId,
      resource,
      remoteAddress: request.socket.remoteAddress ?? 'unknown',
      userAgent: (request.headers['user-agent'] ?? '').slice(0, 160),
    }
    const presentedRefreshToken = grantType === 'refresh_token' ? form.get('refresh_token') ?? '' : ''
    audit({
      event: 'token_request',
      ...requestContext,
      outcome: 'received',
      ...(grantType === 'refresh_token' ? { presentedRefreshFingerprint: auditFingerprint(presentedRefreshToken) } : {}),
    })

    return withTokenMutation(async () => {
    if (grantType === 'refresh_token') {
      const now = Date.now()
      cleanup(now)
      const fingerprint = refreshTokenFingerprint(presentedRefreshToken)
      const saved = refreshTokens.get(presentedRefreshToken)
      if (!client.grantTypes.includes('refresh_token') || form.get('resource') !== resource) {
        audit({ event: 'refresh_token_rejected', ...requestContext, outcome: 'rejected', reason: 'client_not_allowed_or_resource_mismatch', presentedRefreshFingerprint: auditFingerprint(presentedRefreshToken) })
        return json(response, 400, { error: 'invalid_grant' })
      }
      if (saved === undefined) {
        const consumed = consumedRefreshTokens.get(fingerprint)
        if (consumed !== undefined && consumed.expiresAt > now
          && consumed.clientId === clientId && consumed.resource === resource) {
          const replacementAccess = consumed.replacementAccessToken === undefined ? undefined : accessTokens.get(consumed.replacementAccessToken)
          const replacementRefresh = consumed.replacementRefreshToken === undefined ? undefined : refreshTokens.get(consumed.replacementRefreshToken)
          if (consumed.retryUntil !== undefined && consumed.retryUntil > now
            && replacementAccess !== undefined && replacementAccess.expiresAt > now
            && replacementRefresh !== undefined && replacementRefresh.expiresAt > now) {
            audit({ event: 'refresh_token_retry_reused', ...requestContext, outcome: 'idempotent_success', reason: 'within_concurrent_refresh_grace', presentedRefreshFingerprint: auditFingerprint(presentedRefreshToken), grantFingerprint: auditFingerprint(consumed.grantId), issuedAccessFingerprint: auditFingerprint(consumed.replacementAccessToken!), issuedRefreshFingerprint: auditFingerprint(consumed.replacementRefreshToken!) })
            return json(response, 200, {
              access_token: consumed.replacementAccessToken,
              token_type: 'Bearer',
              expires_in: Math.max(0, Math.floor((replacementAccess.expiresAt - now) / 1_000)),
              refresh_token: consumed.replacementRefreshToken,
            })
          }
          audit({ event: 'refresh_token_replay_detected', ...requestContext, outcome: 'replay', reason: 'presented_token_already_consumed', presentedRefreshFingerprint: auditFingerprint(presentedRefreshToken), grantFingerprint: auditFingerprint(consumed.grantId) })
          const revoked = await revokeGrantId(consumed.grantId, { ...consumed, reason: 'refresh_token_reuse' })
          return json(response, revoked ? 400 : 503, { error: revoked ? 'invalid_grant' : 'temporarily_unavailable' })
        }
        audit({ event: 'refresh_token_rejected', ...requestContext, outcome: 'rejected', reason: 'unknown_or_expired_token', presentedRefreshFingerprint: auditFingerprint(presentedRefreshToken) })
        return json(response, 400, { error: 'invalid_grant' })
      }
      if (saved.expiresAt <= now || saved.clientId !== clientId || saved.resource !== resource
        || (saved.grantId !== undefined && revokedGrants.has(saved.grantId))) {
        audit({ event: 'refresh_token_rejected', ...requestContext, outcome: 'rejected', reason: 'expired_client_resource_or_revoked_grant', presentedRefreshFingerprint: auditFingerprint(presentedRefreshToken), ...(saved.grantId === undefined ? {} : { grantFingerprint: auditFingerprint(saved.grantId) }) })
        return json(response, 400, { error: 'invalid_grant' })
      }
      if (consumedRefreshTokens.size >= MAX_CONSUMED_REFRESH_TOKENS && !consumedRefreshTokens.has(fingerprint)) {
        audit({ event: 'refresh_token_rejected', ...requestContext, outcome: 'temporarily_unavailable', reason: 'consumed_token_capacity_reached', presentedRefreshFingerprint: auditFingerprint(presentedRefreshToken) })
        return json(response, 503, { error: 'temporarily_unavailable' })
      }
      refreshTokens.delete(presentedRefreshToken)
      cleanup(now)
      const accessToken = randomId()
      const nextRefreshToken = randomId()
      // Upgrade legacy refresh grants on their first rotation. Access tokens
      // issued before grant IDs existed are not eligible for Events identity;
      // the newly issued token receives a stable per-grant principal.
      const grantId = saved.grantId ?? randomId()
      const legacyClientId = saved.grantId === undefined
      const legacyAccessTokens: [string, AccessToken][] = []
      const legacyRefreshTokens: [string, RefreshToken][] = []
      if (legacyClientId) {
        // The v1 store did not associate access tokens with individual grants.
        // Retire that client-wide legacy identity instead of guessing which
        // old access tokens belong to this refresh grant.
        for (const [token, entry] of accessTokens) {
          if (entry.grantId === undefined && entry.clientId === clientId && entry.resource === resource) {
            legacyAccessTokens.push([token, entry])
            accessTokens.delete(token)
          }
        }
        for (const [token, entry] of refreshTokens) {
          if (entry.grantId === undefined && entry.clientId === clientId && entry.resource === resource) {
            legacyRefreshTokens.push([token, entry])
            refreshTokens.delete(token)
          }
        }
      }
      const refreshExpiresAt = now + REFRESH_TOKEN_TTL_MS
      const previousConsumedRefreshTokens = new Map(
        [...consumedRefreshTokens].filter(([, consumed]) =>
          consumed.grantId === grantId && consumed.clientId === clientId && consumed.resource === resource),
      )
      const previousFingerprintEntry = consumedRefreshTokens.get(fingerprint)
      // Refresh-token expiry is rolling. Keep every consumed token in this
      // grant family replay-detectable until the current replacement expires;
      // otherwise an older fingerprint could age out while the grant remains
      // alive through subsequent rotations.
      for (const [consumedFingerprint, consumed] of consumedRefreshTokens) {
        if (consumed.grantId === grantId && consumed.clientId === clientId && consumed.resource === resource) {
          consumedRefreshTokens.set(consumedFingerprint, { ...consumed, expiresAt: refreshExpiresAt })
        }
      }
      consumedRefreshTokens.set(fingerprint, {
        clientId,
        grantId,
        resource,
        expiresAt: refreshExpiresAt,
        retryUntil: now + REFRESH_RETRY_GRACE_MS,
        replacementAccessToken: accessToken,
        replacementRefreshToken: nextRefreshToken,
        ...(legacyClientId ? { legacyClientId: true } : {}),
      })
      accessTokens.set(accessToken, {
        resource,
        expiresAt: now + ACCESS_TOKEN_TTL_MS,
        clientId,
        grantId,
      })
      refreshTokens.set(nextRefreshToken, {
        clientId,
        grantId,
        resource,
        expiresAt: refreshExpiresAt,
      })
      cleanup(now)
      try {
        await persistTokens()
      } catch (error) {
        accessTokens.delete(accessToken)
        refreshTokens.delete(nextRefreshToken)
        for (const [consumedFingerprint, consumed] of consumedRefreshTokens) {
          if (consumed.grantId === grantId && consumed.clientId === clientId && consumed.resource === resource) {
            consumedRefreshTokens.delete(consumedFingerprint)
          }
        }
        for (const [consumedFingerprint, consumed] of previousConsumedRefreshTokens) {
          consumedRefreshTokens.set(consumedFingerprint, consumed)
        }
        if (previousFingerprintEntry !== undefined && !previousConsumedRefreshTokens.has(fingerprint)) {
          consumedRefreshTokens.set(fingerprint, previousFingerprintEntry)
        }
        refreshTokens.set(presentedRefreshToken, saved)
        for (const [token, entry] of legacyAccessTokens) accessTokens.set(token, entry)
        for (const [token, entry] of legacyRefreshTokens) refreshTokens.set(token, entry)
        input.onPersistenceError?.(error)
        audit({ event: 'token_store_write_failed', ...requestContext, outcome: 'failed', reason: 'refresh_token_rotation' })
        audit({ event: 'refresh_token_rotation', ...requestContext, outcome: 'persistence_failed', reason: 'token_store_write_failed', presentedRefreshFingerprint: auditFingerprint(presentedRefreshToken), grantFingerprint: auditFingerprint(grantId) })
        return json(response, 503, { error: 'temporarily_unavailable' })
      }
      if (legacyClientId) {
        try { await input.onGrantRevoked?.(oauthLegacyPrincipal(clientId)) } catch (error) { input.onPersistenceError?.(error) }
      }
      audit({
        event: 'refresh_token_rotation',
        ...requestContext,
        outcome: 'success',
        presentedRefreshFingerprint: auditFingerprint(presentedRefreshToken),
        grantFingerprint: auditFingerprint(grantId),
        issuedAccessFingerprint: auditFingerprint(accessToken),
        issuedRefreshFingerprint: auditFingerprint(nextRefreshToken),
        accessExpiresAt: new Date(now + ACCESS_TOKEN_TTL_MS).toISOString(),
        refreshExpiresAt: new Date(refreshExpiresAt).toISOString(),
      })
      return json(response, 200, {
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: ACCESS_TOKEN_TTL_MS / 1_000,
        refresh_token: nextRefreshToken,
      })
    }

    const code = form.get('code') ?? ''
    const authorization = codes.get(code)
    codes.delete(code)
    const redirectUri = form.get('redirect_uri') ?? ''
    const verifier = form.get('code_verifier') ?? ''
    const requestedResource = form.get('resource') ?? ''
    if (authorization === undefined || authorization.expiresAt <= Date.now()
      || authorization.clientId !== clientId || authorization.redirectUri !== redirectUri
      || authorization.resource !== resource || requestedResource !== resource
      || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) {
      return json(response, 400, { error: 'invalid_grant' })
    }
    if (!client.grantTypes.includes('authorization_code') || !client.redirectUris.includes(redirectUri)) {
      return json(response, 400, { error: 'invalid_client' })
    }
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    if (!sameSecret(authorization.challenge, challenge)) return json(response, 400, { error: 'invalid_grant' })
    const now = Date.now()
    cleanup(now)
    const accessToken = randomId()
    const grantId = randomId()
    accessTokens.set(accessToken, { resource, expiresAt: now + ACCESS_TOKEN_TTL_MS, clientId, grantId })
    const tokenResponse: Record<string, unknown> = {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: ACCESS_TOKEN_TTL_MS / 1_000,
    }
    if (client.grantTypes.includes('refresh_token')) {
      const refreshToken = randomId()
      refreshTokens.set(refreshToken, {
        clientId,
        grantId,
        resource,
        expiresAt: now + REFRESH_TOKEN_TTL_MS,
      })
      tokenResponse.refresh_token = refreshToken
    }
    cleanup(now)
    try {
      await persistTokens()
    } catch (error) {
      accessTokens.delete(accessToken)
      if (tokenResponse.refresh_token !== undefined) refreshTokens.delete(tokenResponse.refresh_token as string)
      input.onPersistenceError?.(error)
      audit({ event: 'token_store_write_failed', ...requestContext, outcome: 'failed', reason: 'authorization_code_exchange' })
      audit({ event: 'authorization_code_exchange', ...requestContext, outcome: 'persistence_failed', reason: 'token_store_write_failed' })
      return json(response, 503, { error: 'temporarily_unavailable' })
    }
    audit({
      event: 'authorization_code_exchange',
      ...requestContext,
      outcome: 'success',
      grantFingerprint: auditFingerprint(grantId),
      issuedAccessFingerprint: auditFingerprint(accessToken),
      ...(typeof tokenResponse.refresh_token === 'string' ? { issuedRefreshFingerprint: auditFingerprint(tokenResponse.refresh_token) } : {}),
      accessExpiresAt: new Date(now + ACCESS_TOKEN_TTL_MS).toISOString(),
      ...(typeof tokenResponse.refresh_token === 'string' ? { refreshExpiresAt: new Date(now + REFRESH_TOKEN_TTL_MS).toISOString() } : {}),
    })
    json(response, 200, tokenResponse)
    })
  }

  const handleRevoke = async (request: IncomingMessage, response: ServerResponse, resource: string): Promise<void> => {
    await ensureTokensReady()
    if (request.method !== 'POST') return noMethod(response, 'POST')
    const body = await readBody(request)
    if (body === undefined) return json(response, 413, { error: 'invalid_request' })
    const form = new URLSearchParams(body)
    const token = form.get('token') ?? ''
    const clientId = form.get('client_id') ?? ''
    if (token === '' || token.length > 8_192) return json(response, 400, { error: 'invalid_request' })
    const client = await resolveClient(clientId)
    if (client === undefined) return json(response, 401, { error: 'invalid_client' })

    return withTokenMutation(async () => {
      const access = accessTokens.get(token)
      const refresh = refreshTokens.get(token)
      let revoked = true
      if (access !== undefined && access.clientId === clientId && access.resource === resource) {
        revoked = access.grantId === undefined
          ? await revokeLegacyClient(clientId, resource)
          : await revokeGrantId(access.grantId, { clientId, resource, expiresAt: access.expiresAt })
      } else if (refresh !== undefined && refresh.clientId === clientId && refresh.resource === resource) {
        revoked = refresh.grantId === undefined
          ? await revokeLegacyClient(clientId, resource)
          : await revokeGrantId(refresh.grantId, { clientId, resource, expiresAt: refresh.expiresAt })
      } else {
        const consumed = consumedRefreshTokens.get(refreshTokenFingerprint(token))
        if (consumed !== undefined && consumed.clientId === clientId && consumed.resource === resource) {
          revoked = await revokeGrantId(consumed.grantId, consumed)
        }
      }
      if (!revoked) return json(response, 503, { error: 'temporarily_unavailable' })
      // RFC 7009 intentionally does not disclose whether an otherwise
      // well-formed token existed or belonged to this client.
      json(response, 200, {})
    })
  }

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<boolean> => {
    // Load persisted bearer state before the MCP request guard validates a token.
    await clientsReady
    await ensureTokensReady()
    const current = syncState()
    if (tokensNeedPersistence) {
      try {
        await persistTokens()
        tokensNeedPersistence = false
      } catch (error) {
        input.onPersistenceError?.(error)
      }
    }
    const pathname = (request.url ?? '/').split('?')[0] ?? '/'
    if (!isReservedPath(pathname)) return false
    if (!current.enabled) {
      json(response, 404, { error: 'not_found' })
      return true
    }
    if (pathname === '/.well-known/oauth-protected-resource'
      || pathname === `/.well-known/oauth-protected-resource${input.getConfig().http.path}`) {
      if (request.method !== 'GET') noMethod(response, 'GET')
      else json(response, 200, resourceMetadata(current.issuer, current.resource))
      return true
    }
    if (pathname === '/.well-known/oauth-authorization-server') {
      if (request.method !== 'GET') noMethod(response, 'GET')
      else json(response, 200, authorizationMetadata(current.issuer))
      return true
    }
    if (pathname === '/oauth/register') {
      await handleRegister(request, response)
      return true
    }
    if (pathname === '/oauth/authorize') {
      await handleAuthorize(request, response, current.issuer, current.resource)
      return true
    }
    if (pathname === '/oauth/token') {
      await handleToken(request, response, current.resource)
      return true
    }
    if (pathname === '/oauth/revoke') {
      await handleRevoke(request, response, current.resource)
      return true
    }
    json(response, 404, { error: 'not_found' })
    return true
  }

  return {
    isReservedPath,
    handle,
    prepare: async () => {
      await clientsReady
      await ensureTokensReady()
      syncState()
    },
    syncConfig: () => {
      syncState()
      if (tokensNeedPersistence) {
        void persistTokens().then(() => { tokensNeedPersistence = false }).catch((error: unknown) => input.onPersistenceError?.(error))
      }
    },
    isEnabled: () => syncState().enabled,
    validateAccessToken: (token) => {
      const current = syncState()
      if (!current.enabled || token === undefined || token === '') return false
      const now = Date.now()
      cleanup(now)
      const entry = accessTokens.get(token)
      return entry !== undefined && entry.resource === current.resource && entry.expiresAt > now
    },
    getAccessTokenPrincipal: (token) => {
      const current = syncState()
      if (!current.enabled || token === undefined || token === '') return undefined
      const now = Date.now()
      cleanup(now)
      const entry = accessTokens.get(token)
      if (entry === undefined || entry.resource !== current.resource || entry.expiresAt <= now) return undefined
      return entry.grantId !== undefined
        ? `oauth-grant:${createHash('sha256').update(`oauth-grant:${entry.grantId}`).digest('hex')}`
        : entry.clientId === undefined
        ? undefined
        : `oauth:${createHash('sha256').update(`oauth:${entry.clientId}`).digest('hex')}`
    },
    isAccessTokenPrincipalActive: (principal) => {
      const current = syncState()
      if (!current.enabled) return false
      const now = Date.now()
      cleanup(now)
      for (const entry of accessTokens.values()) {
        if (entry.resource !== current.resource || entry.expiresAt <= now) continue
        const candidate = entry.grantId !== undefined
          ? `oauth-grant:${createHash('sha256').update(`oauth-grant:${entry.grantId}`).digest('hex')}`
          : entry.clientId === undefined
          ? undefined
          : `oauth:${createHash('sha256').update(`oauth:${entry.clientId}`).digest('hex')}`
        if (candidate !== undefined && candidate === principal) return true
      }
      // An OAuth authorization grant may keep its webhook subscription alive between short
      // access-token renewals. A still-valid refresh grant is the durable proof
      // that the client remains authorized; it also means a quiet ChatGPT
      // conversation does not lose its event stream after the one-hour access
      // token expires.
      for (const entry of refreshTokens.values()) {
        if (entry.resource !== current.resource || entry.expiresAt <= now) continue
        const candidate = entry.grantId !== undefined
          ? `oauth-grant:${createHash('sha256').update(`oauth-grant:${entry.grantId}`).digest('hex')}`
          : `oauth:${createHash('sha256').update(`oauth:${entry.clientId}`).digest('hex')}`
        if (candidate === principal) return true
      }
      return false
    },
    revokeAccessTokenGrant: async (principal) => withTokenMutation(async () => {
      if (!principal.startsWith('oauth-grant:')) return false
      for (const [grantId, details] of revokedGrants) {
        if (oauthGrantPrincipal(grantId) === principal) return revokeGrantId(grantId, details)
      }
      let target: { grantId: string; clientId: string; resource: string; expiresAt: number } | undefined
      for (const entry of accessTokens.values()) {
        if (entry.grantId !== undefined && entry.clientId !== undefined && oauthGrantPrincipal(entry.grantId) === principal) {
          target = { grantId: entry.grantId, clientId: entry.clientId, resource: entry.resource, expiresAt: entry.expiresAt }
          break
        }
      }
      if (target === undefined) {
        for (const entry of refreshTokens.values()) {
          if (entry.grantId !== undefined && oauthGrantPrincipal(entry.grantId) === principal) {
            target = { grantId: entry.grantId, clientId: entry.clientId, resource: entry.resource, expiresAt: entry.expiresAt }
            break
          }
        }
      }
      if (target === undefined) {
        for (const entry of consumedRefreshTokens.values()) {
          if (oauthGrantPrincipal(entry.grantId) === principal) {
            target = { grantId: entry.grantId, clientId: entry.clientId, resource: entry.resource, expiresAt: entry.expiresAt }
            break
          }
        }
      }
      return target === undefined ? false : revokeGrantId(target.grantId, target)
    }),
    challenge: () => {
      const current = syncState()
      if (!current.enabled) return 'Bearer realm="dsh-mcp-server-pro"'
      return `Bearer resource_metadata="${current.issuer}/.well-known/oauth-protected-resource${input.getConfig().http.path}"`
    },
    get paths() {
      return paths()
    },
  }
}
