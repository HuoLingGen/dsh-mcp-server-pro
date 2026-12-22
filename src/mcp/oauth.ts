import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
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
}

interface LoginFailures {
  count: number
  startedAt: number
}

export interface OAuthServer {
  /** Whether a pathname belongs to this server's reserved OAuth namespace. */
  isReservedPath(pathname: string): boolean
  /** Handle a reserved OAuth path. Returns false only for paths outside that namespace. */
  handle(request: IncomingMessage, response: ServerResponse): Promise<boolean>
  /** Observe settings changes so disabling OAuth revokes issued tokens immediately. */
  syncConfig(): void
  /** Validate an issued access token for this MCP resource. */
  validateAccessToken(token: string | undefined): boolean
  /** The RFC 9728 metadata URL advertised in a 401 challenge. */
  challenge(): string
  /** Extra exact paths that must be mounted beside the MCP endpoint. */
  readonly paths: readonly string[]
}

function randomId(bytes = 32): string {
  return randomBytes(bytes).toString('base64url')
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

function html(response: ServerResponse, status: number, value: string): void {
  const body = Buffer.from(value, 'utf8')
  response.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': String(body.byteLength),
    'cache-control': 'no-store',
    pragma: 'no-cache',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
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

/**
 * A deliberately small, single-operator OAuth 2.1 authorization server for the
 * MCP endpoint. It keeps the protocol state in memory: a DSH restart invalidates
 * issued access tokens and clients can simply authorize again. No proxy, tunnel,
 * database, external identity provider or hand-written cryptography is required.
 *
 * The operator authenticates on the consent page with the existing DSH endpoint
 * secret. The MCP endpoint continues accepting that legacy secret as well.
 */
export function createOAuthServer(input: {
  readonly getConfig: () => { readonly oauth: OAuthConfig; readonly http: { readonly path: string } }
  readonly getOperatorToken: () => string
  /** Override the DSH_HOME client registry path in tests or embedded hosts. */
  readonly clientStorePath?: string
  readonly onPersistenceError?: (error: unknown) => void
}): OAuthServer {
  const clients = new Map<string, OAuthClient>()
  const clientStoreFile = input.clientStorePath ?? join(resolveDshHome(), 'dsh-as-mcp', 'oauth-clients.json')
  const pending = new Map<string, PendingAuthorization>()
  const codes = new Map<string, AuthorizationCode>()
  const accessTokens = new Map<string, AccessToken>()
  const loginFailures = new Map<string, LoginFailures>()
  const registrationAttempts = new Map<string, LoginFailures>()
  let lastIdentity = ''
  let wasEnabled = false
  let persistTail: Promise<void> = Promise.resolve()

  const clientsReady = (async (): Promise<void> => {
    try {
      const metadata = await lstat(clientStoreFile)
      if (!metadata.isFile() || metadata.isSymbolicLink()) throw new Error('OAuth client registry is not a regular file')
      const parsed: unknown = JSON.parse(await readFile(clientStoreFile, 'utf8'))
      if (!Array.isArray(parsed)) throw new Error('OAuth client registry has an invalid shape')
      for (const candidate of parsed) {
        if (typeof candidate !== 'object' || candidate === null) continue
        const value = candidate as Record<string, unknown>
        if (typeof value.clientId !== 'string' || !/^[A-Za-z0-9_-]{20,}$/.test(value.clientId)
          || typeof value.clientName !== 'string' || !Array.isArray(value.redirectUris)
          || value.redirectUris.length === 0 || !value.redirectUris.every((uri) => typeof uri === 'string' && validRedirectUri(uri))) continue
        clients.set(value.clientId, {
          clientId: value.clientId,
          clientName: value.clientName.slice(0, 120),
          redirectUris: value.redirectUris as string[],
        })
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') input.onPersistenceError?.(error)
    }
  })()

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
      loginFailures.clear()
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
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code'],
    token_endpoint_auth_methods_supported: ['none'],
    code_challenge_methods_supported: ['S256'],
    authorization_response_iss_parameter_supported: true,
    client_id_metadata_document_supported: false,
  })

  const cleanup = (now: number): void => {
    for (const [key, value] of pending) if (value.expiresAt <= now) pending.delete(key)
    for (const [key, value] of codes) if (value.expiresAt <= now) codes.delete(key)
    for (const [key, value] of accessTokens) if (value.expiresAt <= now) accessTokens.delete(key)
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
    if (value.grant_types !== undefined
      && (!Array.isArray(value.grant_types) || value.grant_types.length !== 1 || value.grant_types[0] !== 'authorization_code')) {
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
    const client = { clientId, clientName, redirectUris: redirectUris as string[] }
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
        grant_types: ['authorization_code'],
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
      const client = clients.get(clientId)
      if (url.searchParams.get('response_type') !== 'code' || client === undefined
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
<label for="password">DSH endpoint token</label><input id="password" name="password" type="password" autocomplete="current-password" required>
<p><label><input type="checkbox" name="consent" value="yes" required> I approve this client accessing the MCP tools available to this endpoint.</label></p>
<button type="submit">Authorize</button></form></main></html>`)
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
    pending.delete(nonce)
    if (authorization === undefined || authorization.expiresAt <= Date.now()) {
      return html(response, 400, errorPage('This authorization request has expired. Start again from your MCP client.'))
    }
    const address = request.socket.remoteAddress ?? 'unknown'
    const now = Date.now()
    const failures = loginFailures.get(address)
    if (failures !== undefined && now - failures.startedAt < LOGIN_WINDOW_MS && failures.count >= MAX_LOGIN_FAILURES) {
      return html(response, 429, errorPage('Too many failed attempts. Wait 15 minutes and try again.'))
    }
    if (form.get('consent') !== 'yes' || !sameSecret(input.getOperatorToken(), form.get('password') ?? '')) {
      const current = failures !== undefined && now - failures.startedAt < LOGIN_WINDOW_MS
        ? failures
        : { count: 0, startedAt: now }
      current.count += 1
      loginFailures.set(address, current)
      cleanup(now)
      return html(response, 401, errorPage('The token was not accepted or consent was not granted.'))
    }
    loginFailures.delete(address)
    const client = clients.get(authorization.clientId)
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
    response.writeHead(302, { location: redirect.toString(), 'cache-control': 'no-store', pragma: 'no-cache' })
    response.end()
  }

  const handleToken = async (request: IncomingMessage, response: ServerResponse, resource: string): Promise<void> => {
    if (request.method !== 'POST') return noMethod(response, 'POST')
    const body = await readBody(request)
    if (body === undefined) return json(response, 413, { error: 'invalid_request' })
    const form = new URLSearchParams(body)
    if (form.get('grant_type') !== 'authorization_code') return json(response, 400, { error: 'unsupported_grant_type' })
    const code = form.get('code') ?? ''
    const authorization = codes.get(code)
    codes.delete(code)
    const clientId = form.get('client_id') ?? ''
    const redirectUri = form.get('redirect_uri') ?? ''
    const verifier = form.get('code_verifier') ?? ''
    const requestedResource = form.get('resource') ?? ''
    if (authorization === undefined || authorization.expiresAt <= Date.now()
      || authorization.clientId !== clientId || authorization.redirectUri !== redirectUri
      || authorization.resource !== resource || requestedResource !== resource
      || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) {
      return json(response, 400, { error: 'invalid_grant' })
    }
    const client = clients.get(clientId)
    if (client === undefined || !client.redirectUris.includes(redirectUri)) {
      return json(response, 400, { error: 'invalid_client' })
    }
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    if (!sameSecret(authorization.challenge, challenge)) return json(response, 400, { error: 'invalid_grant' })
    const now = Date.now()
    cleanup(now)
    const accessToken = randomId()
    accessTokens.set(accessToken, { resource, expiresAt: now + ACCESS_TOKEN_TTL_MS })
    cleanup(now)
    json(response, 200, {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: ACCESS_TOKEN_TTL_MS / 1_000,
    })
  }

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<boolean> => {
    const pathname = (request.url ?? '/').split('?')[0] ?? '/'
    if (!isReservedPath(pathname)) return false
    const current = syncState()
    if (!current.enabled) {
      json(response, 404, { error: 'not_found' })
      return true
    }
    await clientsReady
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
    json(response, 404, { error: 'not_found' })
    return true
  }

  return {
    isReservedPath,
    handle,
    syncConfig: () => { syncState() },
    validateAccessToken: (token) => {
      const current = syncState()
      if (!current.enabled || token === undefined || token === '') return false
      const now = Date.now()
      cleanup(now)
      const entry = accessTokens.get(token)
      return entry !== undefined && entry.resource === current.resource && entry.expiresAt > now
    },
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
