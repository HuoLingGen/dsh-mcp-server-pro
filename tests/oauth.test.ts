import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import type { AddressInfo } from 'node:net'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { defaultConfig } from '../src/defaults.js'
import { createOAuthServer, isPublicCimdAddress, shouldUseCimdProxy, validateCimdClientDocument, type OAuthAuditEvent } from '../src/mcp/oauth.js'
import { createOAuthAuditWriter } from '../src/mcp/oauth-audit.js'

const servers: Server[] = []
const storeDirectories: string[] = []

describe('OAuth JSONL audit writer', () => {
  it('appends one JSON object per line and excludes unapproved secret fields', () => {
    const directory = mkdtempSync(join(tmpdir(), 'dsh-oauth-audit-'))
    storeDirectories.push(directory)
    const path = join(directory, 'oauth-audit.jsonl')
    const errors: unknown[] = []
    const write = createOAuthAuditWriter(path, (error) => errors.push(error))
    const event = {
      event: 'authorization_code_exchange', timestamp: new Date().toISOString(), outcome: 'success',
      clientId: 'public-client-id', grantFingerprint: 'fingerprint-only',
      access_token: 'DO-NOT-WRITE-ACCESS-TOKEN', refresh_token: 'DO-NOT-WRITE-REFRESH-TOKEN',
      authorizationCode: 'DO-NOT-WRITE-CODE', password: 'DO-NOT-WRITE-PASSWORD',
    } as unknown as OAuthAuditEvent

    write(event)
    write({ ...event, event: 'refresh_token_rotation' })

    const lines = readFileSync(path, 'utf8').trim().split(/\r?\n/)
    expect(lines).toHaveLength(2)
    expect(JSON.parse(lines[0]!)).toMatchObject({ event: 'authorization_code_exchange', outcome: 'success' })
    expect(readFileSync(path, 'utf8')).not.toContain('DO-NOT-WRITE')
    expect(errors).toHaveLength(0)
  })

  it('reports an unsafe symlink path without writing through it', () => {
    const directory = mkdtempSync(join(tmpdir(), 'dsh-oauth-audit-link-'))
    storeDirectories.push(directory)
    const target = join(directory, 'target.jsonl')
    const path = join(directory, 'oauth-audit.jsonl')
    writeFileSync(target, 'untouched\n')
    try {
      symlinkSync(target, path)
    } catch {
      return // Symlink creation may be unavailable to the current Windows identity.
    }
    const errors: unknown[] = []
    createOAuthAuditWriter(path, (error) => errors.push(error))({ event: 'test', timestamp: new Date().toISOString() })
    expect(readFileSync(target, 'utf8')).toBe('untouched\n')
    expect(errors).toHaveLength(1)
  })
})

async function startOAuth(
  clientStorePath?: string,
  resolveCimdClient?: NonNullable<Parameters<typeof createOAuthServer>[0]['resolveCimdClient']>,
  issuerOverride?: string,
  onGrantRevoked?: NonNullable<Parameters<typeof createOAuthServer>[0]['onGrantRevoked']>,
  onAuditEvent?: (event: OAuthAuditEvent) => void,
): Promise<{
  issuer: string
  resource: string
  clientStorePath: string
  config: ReturnType<typeof defaultConfig>
  oauth: ReturnType<typeof createOAuthServer>
  close(): Promise<void>
}> {
  const config = defaultConfig()
  const storeDirectory = clientStorePath === undefined ? mkdtempSync(join(tmpdir(), 'dsh-mcp-server-pro-oauth-')) : undefined
  if (storeDirectory !== undefined) storeDirectories.push(storeDirectory)
  const registryPath = clientStorePath ?? join(storeDirectory!, 'oauth-clients.json')
  const oauth = createOAuthServer({
    getConfig: () => config,
    getOperatorPassword: () => config.oauth.adminPassword,
    clientStorePath: registryPath,
    tokenStorePath: join(dirname(registryPath), 'oauth-tokens.json'),
    resolveCimdClient,
    onGrantRevoked,
    onAuditEvent,
  })
  const server = createServer((request, response) => {
    void oauth.handle(request, response).then((handled) => {
      if (!handled) {
        response.writeHead(404)
        response.end()
      }
    }).catch(() => {
      if (!response.headersSent) response.writeHead(500)
      response.end()
    })
  })
  servers.push(server)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address() as AddressInfo
  const issuer = `http://127.0.0.1:${address.port}`
  config.auth.token = 'legacy-api-key-for-tests'
  config.oauth.adminPassword = 'operator-secret-for-tests'
  config.oauth.enabled = true
  config.oauth.issuer = issuerOverride ?? issuer
  const resource = `${config.oauth.issuer}${config.http.path}`
  return {
    issuer,
    resource,
    clientStorePath: registryPath,
    config,
    oauth,
    close: async () => await new Promise<void>((resolve, reject) => {
      server.close((error) => error === undefined ? resolve() : reject(error))
    }),
  }
}

async function registerClient(
  issuer: string,
  redirectUri = 'http://127.0.0.1:43210/callback',
  grantTypes: string[] = ['authorization_code'],
): Promise<string> {
  const response = await fetch(`${issuer}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: 'OAuth test client',
      redirect_uris: [redirectUri],
      grant_types: grantTypes,
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }),
  })
  expect(response.status).toBe(201)
  const result = await response.json() as { client_id: string }
  return result.client_id
}

async function authorize(input: {
  issuer: string
  resource: string
  clientId: string
  redirectUri: string
  verifier: string
}): Promise<{ code: string; state: string }> {
  const challenge = createHash('sha256').update(input.verifier).digest('base64url')
  const state = randomBytes(18).toString('base64url')
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: input.clientId,
    redirect_uri: input.redirectUri,
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    resource: input.resource,
  })
  const page = await fetch(`${input.issuer}/oauth/authorize?${query}`)
  const body = await page.text()
  expect(page.status, body).toBe(200)
  const nonce = /name="nonce" value="([^"]+)"/.exec(body)?.[1]
  expect(nonce).toBeTruthy()
  const form = new URLSearchParams({
    nonce: nonce!,
    password: 'operator-secret-for-tests',
    consent: 'yes',
  })
  const approved = await fetch(`${input.issuer}/oauth/authorize`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      origin: input.issuer,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: form,
  })
  expect(approved.status).toBe(200)
  const successPage = await approved.text()
  expect(successPage).toContain('window.location.replace(callbackUrl)')
  expect(successPage).toContain('Continue to client')
  const serializedCallback = /const callbackUrl = ("(?:\\.|[^"\\])*");/.exec(successPage)?.[1]
  expect(serializedCallback).toBeTruthy()
  const callback = new URL(JSON.parse(serializedCallback!) as string)
  expect(callback.searchParams.get('state')).toBe(state)
  expect(callback.searchParams.get('iss')).toBe(input.issuer)
  return { code: callback.searchParams.get('code')!, state }
}

async function exchange(input: {
  issuer: string
  resource: string
  clientId: string
  redirectUri: string
  code: string
  verifier: string
}): Promise<Response> {
  return await fetch(`${input.issuer}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: input.clientId,
      redirect_uri: input.redirectUri,
      code: input.code,
      code_verifier: input.verifier,
      resource: input.resource,
    }),
  })
}

afterEach(async () => {
  for (const server of servers.splice(0)) {
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  for (const directory of storeDirectories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe('optional MCP OAuth 2.1 server', () => {
  it('restores persisted access and refresh tokens after restart without matching registry issuer metadata', async () => {
    const first = await startOAuth()
    let restarted: Awaited<ReturnType<typeof startOAuth>> | undefined
    try {
      const redirectUri = 'http://127.0.0.1:43210/callback'
      const clientId = await registerClient(first.issuer, redirectUri, ['authorization_code', 'refresh_token'])
      const verifier = randomBytes(32).toString('base64url')
      const authorization = await authorize({ issuer: first.issuer, resource: first.resource, clientId, redirectUri, verifier })
      const issued = await exchange({ issuer: first.issuer, resource: first.resource, clientId, redirectUri, code: authorization.code, verifier })
      expect(issued.status).toBe(200)
      const initial = await issued.json() as { access_token: string; refresh_token: string }
      await first.close()

      const tokenStorePath = join(dirname(first.clientStorePath), 'oauth-tokens.json')
      const persisted = JSON.parse(readFileSync(tokenStorePath, 'utf8')) as Record<string, unknown>
      // These metadata fields are informational. A changed issuer/resource
      // setting must not prevent restoring the individual token records.
      persisted.issuer = 'https://previous-deployment.example'
      persisted.resource = 'https://previous-deployment.example/mcp'
      writeFileSync(tokenStorePath, `${JSON.stringify(persisted, null, 2)}\n`)

      // Keep the live resource stable for this test: token audience validation
      // remains enforced independently from the store's top-level metadata.
      restarted = await startOAuth(first.clientStorePath, undefined, first.issuer)
      await restarted.oauth.prepare()
      expect(restarted.oauth.validateAccessToken(initial.access_token)).toBe(true)

      const refreshed = await fetch(`${restarted.issuer}/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: clientId,
          refresh_token: initial.refresh_token,
          resource: first.resource,
        }),
      })
      expect(refreshed.status).toBe(200)
      expect((await refreshed.json() as { refresh_token: string }).refresh_token).toMatch(/^[A-Za-z0-9_-]{40,}$/)
    } finally {
      if (restarted !== undefined) await restarted.close()
      await first.close().catch(() => undefined)
    }
  })

  it('keeps an event principal stable across access-token refresh and revokes it when OAuth is disabled', async () => {
    const running = await startOAuth()
    try {
      const redirectUri = 'http://127.0.0.1:43210/callback'
      const clientId = await registerClient(running.issuer, redirectUri, ['authorization_code', 'refresh_token'])
      const verifier = randomBytes(32).toString('base64url')
      const authorization = await authorize({
        issuer: running.issuer,
        resource: running.resource,
        clientId,
        redirectUri,
        verifier,
      })
      const initialResponse = await exchange({
        issuer: running.issuer,
        resource: running.resource,
        clientId,
        redirectUri,
        code: authorization.code,
        verifier,
      })
      expect(initialResponse.status).toBe(200)
      const initial = await initialResponse.json() as { access_token: string; refresh_token: string }
      const principal = running.oauth.getAccessTokenPrincipal(initial.access_token)
      expect(principal).toMatch(/^oauth-grant:[a-f0-9]{64}$/)
      expect(running.oauth.isAccessTokenPrincipalActive(principal!)).toBe(true)

      // Two authorizations of the same public OAuth client are distinct
      // principals; one ChatGPT user's subscriptions must not expose another's.
      const secondVerifier = randomBytes(32).toString('base64url')
      const secondAuthorization = await authorize({
        issuer: running.issuer,
        resource: running.resource,
        clientId,
        redirectUri,
        verifier: secondVerifier,
      })
      const secondResponse = await exchange({
        issuer: running.issuer,
        resource: running.resource,
        clientId,
        redirectUri,
        code: secondAuthorization.code,
        verifier: secondVerifier,
      })
      expect(secondResponse.status).toBe(200)
      const secondToken = await secondResponse.json() as { access_token: string }
      const secondPrincipal = running.oauth.getAccessTokenPrincipal(secondToken.access_token)
      expect(secondPrincipal).toMatch(/^oauth-grant:[a-f0-9]{64}$/)
      expect(secondPrincipal).not.toBe(principal)
      expect(running.oauth.isAccessTokenPrincipalActive(secondPrincipal!)).toBe(true)

      const refreshedResponse = await fetch(`${running.issuer}/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: clientId,
          refresh_token: initial.refresh_token,
          resource: running.resource,
        }),
      })
      expect(refreshedResponse.status).toBe(200)
      const refreshed = await refreshedResponse.json() as { access_token: string }
      expect(running.oauth.getAccessTokenPrincipal(refreshed.access_token)).toBe(principal)

      const originalNow = Date.now
      try {
        Date.now = () => originalNow() + 2 * 60 * 60_000
        expect(running.oauth.isAccessTokenPrincipalActive(principal!)).toBe(true)
      } finally {
        Date.now = originalNow
      }

      running.config.oauth.enabled = false
      running.oauth.syncConfig()
      expect(running.oauth.isAccessTokenPrincipalActive(principal!)).toBe(false)
    } finally {
      await running.close()
    }
  })

  it('revokes every token in a grant family when a rotated refresh token is replayed', async () => {
    let revokedOwner: string | undefined
    const running = await startOAuth(undefined, undefined, undefined, (owner) => { revokedOwner = owner })
    try {
      const redirectUri = 'http://127.0.0.1:43210/callback'
      const clientId = await registerClient(running.issuer, redirectUri, ['authorization_code', 'refresh_token'])
      const verifier = randomBytes(32).toString('base64url')
      const authorization = await authorize({
        issuer: running.issuer,
        resource: running.resource,
        clientId,
        redirectUri,
        verifier,
      })
      const issued = await exchange({
        issuer: running.issuer,
        resource: running.resource,
        clientId,
        redirectUri,
        code: authorization.code,
        verifier,
      })
      expect(issued.status).toBe(200)
      const original = await issued.json() as { access_token: string; refresh_token: string }
      const principal = running.oauth.getAccessTokenPrincipal(original.access_token)
      expect(principal).toBeTruthy()

      const refresh = (refreshToken: string) => fetch(`${running.issuer}/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: clientId,
          refresh_token: refreshToken,
          resource: running.resource,
        }),
      })

      const rotatedResponse = await refresh(original.refresh_token)
      expect(rotatedResponse.status).toBe(200)
      const rotated = await rotatedResponse.json() as { access_token: string; refresh_token: string }
      expect(running.oauth.getAccessTokenPrincipal(rotated.access_token)).toBe(principal)
      expect(running.oauth.validateAccessToken(original.access_token)).toBe(true)
      expect(running.oauth.validateAccessToken(rotated.access_token)).toBe(true)

      const realNow = Date.now
      Date.now = () => realNow() + 11_000
      const replay = await refresh(original.refresh_token)
      Date.now = realNow
      expect(replay.status).toBe(400)
      expect(await replay.json()).toMatchObject({ error: 'invalid_grant' })

      expect(running.oauth.validateAccessToken(original.access_token)).toBe(false)
      expect(running.oauth.validateAccessToken(rotated.access_token)).toBe(false)
      expect(running.oauth.isAccessTokenPrincipalActive(principal!)).toBe(false)
      expect(revokedOwner).toBe(principal)
      expect((await refresh(rotated.refresh_token)).status).toBe(400)

      const persisted = JSON.parse(readFileSync(join(dirname(running.clientStorePath), 'oauth-tokens.json'), 'utf8')) as {
        version: number
        accessTokens: unknown[]
        refreshTokens: unknown[]
        consumedRefreshTokens: [string, unknown][]
        revokedGrants: unknown[]
      }
      expect(persisted.version).toBe(2)
      expect(persisted.accessTokens).toHaveLength(0)
      expect(persisted.refreshTokens).toHaveLength(0)
      expect(persisted.consumedRefreshTokens).toHaveLength(1)
      expect(persisted.revokedGrants).toHaveLength(1)
      expect(JSON.stringify(persisted)).not.toContain(original.refresh_token)
    } finally {
      await running.close()
    }
  })

  it('deduplicates concurrent refreshes and records token lifecycle evidence', async () => {
    const auditEvents: OAuthAuditEvent[] = []
    const running = await startOAuth(undefined, undefined, undefined, undefined, (event) => auditEvents.push(event))
    try {
      const redirectUri = 'http://127.0.0.1:43210/callback'
      const clientId = await registerClient(running.issuer, redirectUri, ['authorization_code', 'refresh_token'])
      const verifier = randomBytes(32).toString('base64url')
      const authorization = await authorize({ issuer: running.issuer, resource: running.resource, clientId, redirectUri, verifier })
      const issuedResponse = await exchange({ issuer: running.issuer, resource: running.resource, clientId, redirectUri, code: authorization.code, verifier })
      expect(issuedResponse.status).toBe(200)
      const original = await issuedResponse.json() as { access_token: string; refresh_token: string }
      const refresh = () => fetch(`${running.issuer}/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: clientId,
          refresh_token: original.refresh_token,
          resource: running.resource,
        }),
      })

      // Two browser tabs can wake at the same time with the same persisted
      // refresh token. This is a benign duplicate, not proof of token theft.
      const [firstResponse, secondResponse] = await Promise.all([refresh(), refresh()])
      expect(firstResponse.status).toBe(200)
      expect(secondResponse.status).toBe(200)
      const first = await firstResponse.json() as { access_token: string; refresh_token: string }
      const second = await secondResponse.json() as { access_token: string; refresh_token: string }
      expect(second.access_token).toBe(first.access_token)
      expect(second.refresh_token).toBe(first.refresh_token)
      expect(running.oauth.validateAccessToken(first.access_token)).toBe(true)
      expect(running.oauth.isAccessTokenPrincipalActive(running.oauth.getAccessTokenPrincipal(first.access_token)!)).toBe(true)
      expect(auditEvents.map((event) => event.event)).toEqual(expect.arrayContaining([
        'authorization_code_exchange', 'token_request', 'refresh_token_rotation', 'refresh_token_retry_reused',
      ]))
      const issuedEvent = auditEvents.find((event) => event.event === 'authorization_code_exchange' && event.outcome === 'success')!
      const rotated = auditEvents.find((event) => event.event === 'refresh_token_rotation' && event.outcome === 'success')!
      expect(issuedEvent.issuedAccessFingerprint).toBeTruthy()
      expect(issuedEvent.issuedRefreshFingerprint).toBeTruthy()
      expect(rotated.presentedRefreshFingerprint).toBeTruthy()
      expect(rotated.issuedAccessFingerprint).toBeTruthy()
      expect(rotated.issuedRefreshFingerprint).toBeTruthy()
      expect(JSON.stringify(auditEvents)).not.toContain(original.access_token)
      expect(JSON.stringify(auditEvents)).not.toContain(original.refresh_token)
    } finally {
      await running.close()
    }
  })

  it('extends every consumed refresh fingerprint to the latest rolling grant expiry', async () => {
    const running = await startOAuth()
    try {
      const redirectUri = 'http://127.0.0.1:43210/callback'
      const clientId = await registerClient(running.issuer, redirectUri, ['authorization_code', 'refresh_token'])
      const verifier = randomBytes(32).toString('base64url')
      const authorization = await authorize({ issuer: running.issuer, resource: running.resource, clientId, redirectUri, verifier })
      const issued = await exchange({ issuer: running.issuer, resource: running.resource, clientId, redirectUri, code: authorization.code, verifier })
      expect(issued.status).toBe(200)
      const original = await issued.json() as { access_token: string; refresh_token: string }
      const refresh = (refreshToken: string) => fetch(`${running.issuer}/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'refresh_token', client_id: clientId, refresh_token: refreshToken, resource: running.resource }),
      })

      const firstResponse = await refresh(original.refresh_token)
      expect(firstResponse.status).toBe(200)
      const first = await firstResponse.json() as { refresh_token: string }
      const secondResponse = await refresh(first.refresh_token)
      expect(secondResponse.status).toBe(200)
      const second = await secondResponse.json() as { access_token: string; refresh_token: string }

      const persisted = JSON.parse(readFileSync(join(dirname(running.clientStorePath), 'oauth-tokens.json'), 'utf8')) as {
        refreshTokens: [string, { expiresAt: number }][]
        consumedRefreshTokens: [string, { grantId: string; expiresAt: number }][]
      }
      const currentExpiry = persisted.refreshTokens.find(([token]) => token === second.refresh_token)?.[1].expiresAt
      const originalFingerprint = createHash('sha256').update(original.refresh_token).digest('hex')
      const firstFingerprint = createHash('sha256').update(first.refresh_token).digest('hex')
      expect(currentExpiry).toBeDefined()
      expect(persisted.consumedRefreshTokens.find(([fingerprint]) => fingerprint === originalFingerprint)?.[1].expiresAt).toBe(currentExpiry)
      expect(persisted.consumedRefreshTokens.find(([fingerprint]) => fingerprint === firstFingerprint)?.[1].expiresAt).toBe(currentExpiry)

      const realNow = Date.now
      Date.now = () => realNow() + 11_000
      const replay = await refresh(original.refresh_token)
      Date.now = realNow
      expect(replay.status).toBe(400)
      expect(running.oauth.validateAccessToken(second.access_token)).toBe(false)
    } finally {
      await running.close()
    }
  })

  it('restores prior replay-fingerprint expiries when a refresh rotation cannot be persisted', async () => {
    const running = await startOAuth()
    const restoreDateNow = vi.spyOn(Date, 'now')
    try {
      const redirectUri = 'http://127.0.0.1:43210/callback'
      const clientId = await registerClient(running.issuer, redirectUri, ['authorization_code', 'refresh_token'])
      const verifier = randomBytes(32).toString('base64url')
      const authorization = await authorize({ issuer: running.issuer, resource: running.resource, clientId, redirectUri, verifier })
      const issued = await exchange({ issuer: running.issuer, resource: running.resource, clientId, redirectUri, code: authorization.code, verifier })
      expect(issued.status).toBe(200)
      const original = await issued.json() as { access_token: string; refresh_token: string }
      const refresh = (refreshToken: string) => fetch(`${running.issuer}/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'refresh_token', client_id: clientId, refresh_token: refreshToken, resource: running.resource }),
      })

      const firstResponse = await refresh(original.refresh_token)
      expect(firstResponse.status).toBe(200)
      const first = await firstResponse.json() as { refresh_token: string }
      const secondResponse = await refresh(first.refresh_token)
      expect(secondResponse.status).toBe(200)
      const second = await secondResponse.json() as { refresh_token: string }

      const tokenStorePath = join(dirname(running.clientStorePath), 'oauth-tokens.json')
      const tokenStoreBackup = `${tokenStorePath}.test-backup`
      const persisted = JSON.parse(readFileSync(tokenStorePath, 'utf8')) as {
        refreshTokens: [string, { expiresAt: number }][]
      }
      const secondExpiry = persisted.refreshTokens.find(([token]) => token === second.refresh_token)?.[1].expiresAt
      expect(secondExpiry).toBeDefined()

      // Force the next atomic token-store write to fail without changing its prior contents.
      renameSync(tokenStorePath, tokenStoreBackup)
      mkdirSync(tokenStorePath)
      restoreDateNow.mockReturnValue(secondExpiry! - 1)
      const failedRotation = await refresh(second.refresh_token)
      expect(failedRotation.status).toBe(503)
      rmSync(tokenStorePath, { recursive: true, force: true })
      renameSync(tokenStoreBackup, tokenStorePath)

      // The failed rotation must not extend old fingerprints in memory.
      restoreDateNow.mockReturnValue(secondExpiry! + 1)
      const expiredReplay = await refresh(original.refresh_token)
      expect(expiredReplay.status).toBe(400)
      const afterReplay = JSON.parse(readFileSync(tokenStorePath, 'utf8')) as { revokedGrants: unknown[] }
      expect(afterReplay.revokedGrants).toHaveLength(0)
    } finally {
      restoreDateNow.mockRestore()
      await running.close()
    }
  })

  it('preserves the grant after two concurrent refresh attempts use the same token', async () => {
    const running = await startOAuth()
    try {
      const redirectUri = 'http://127.0.0.1:43210/callback'
      const clientId = await registerClient(running.issuer, redirectUri, ['authorization_code', 'refresh_token'])
      const verifier = randomBytes(32).toString('base64url')
      const authorization = await authorize({ issuer: running.issuer, resource: running.resource, clientId, redirectUri, verifier })
      const issued = await exchange({ issuer: running.issuer, resource: running.resource, clientId, redirectUri, code: authorization.code, verifier })
      expect(issued.status).toBe(200)
      const original = await issued.json() as { access_token: string; refresh_token: string }
      const principal = running.oauth.getAccessTokenPrincipal(original.access_token)!
      const refresh = () => fetch(`${running.issuer}/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'refresh_token', client_id: clientId, refresh_token: original.refresh_token, resource: running.resource }),
      })

      const responses = await Promise.all([refresh(), refresh()])
      expect(responses.map((response) => response.status)).toEqual([200, 200])
      const rotated = await responses[0]!.json() as { access_token: string; refresh_token: string }
      const duplicate = await responses[1]!.json() as { access_token: string; refresh_token: string }
      expect(duplicate.access_token).toBe(rotated.access_token)
      expect(duplicate.refresh_token).toBe(rotated.refresh_token)
      expect(running.oauth.validateAccessToken(original.access_token)).toBe(true)
      expect(running.oauth.validateAccessToken(rotated.access_token)).toBe(true)
      expect(running.oauth.isAccessTokenPrincipalActive(principal)).toBe(true)
    } finally {
      await running.close()
    }
  })

  it('restores consumed-token fingerprints and revoked grants after restart', async () => {
    const first = await startOAuth()
    const redirectUri = 'http://127.0.0.1:43210/callback'
    const clientId = await registerClient(first.issuer, redirectUri, ['authorization_code', 'refresh_token'])
    const verifier = randomBytes(32).toString('base64url')
    const authorization = await authorize({ issuer: first.issuer, resource: first.resource, clientId, redirectUri, verifier })
    const issued = await exchange({ issuer: first.issuer, resource: first.resource, clientId, redirectUri, code: authorization.code, verifier })
    expect(issued.status).toBe(200)
    const original = await issued.json() as { access_token: string; refresh_token: string }
    const principal = first.oauth.getAccessTokenPrincipal(original.access_token)!
    const rotatedResponse = await fetch(`${first.issuer}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', client_id: clientId, refresh_token: original.refresh_token, resource: first.resource }),
    })
    expect(rotatedResponse.status).toBe(200)
    const rotated = await rotatedResponse.json() as { access_token: string }
    const registry = first.clientStorePath
    const stableIssuer = first.issuer
    await first.close()

    const restarted = await startOAuth(registry, undefined, stableIssuer)
    try {
      await restarted.oauth.prepare()
      expect(restarted.oauth.validateAccessToken(original.access_token)).toBe(true)
      const replay = await fetch(`${restarted.issuer}/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'refresh_token', client_id: clientId, refresh_token: original.refresh_token, resource: restarted.resource }),
      })
      expect(replay.status).toBe(200)
      const replayed = await replay.json() as { access_token: string }
      expect(replayed.access_token).toBe(rotated.access_token)
      expect(restarted.oauth.validateAccessToken(original.access_token)).toBe(true)
      expect(restarted.oauth.validateAccessToken(rotated.access_token)).toBe(true)
      expect(restarted.oauth.isAccessTokenPrincipalActive(principal)).toBe(true)
    } finally {
      await restarted.close()
    }
  })

  it('advertises and applies RFC 7009 grant-family revocation', async () => {
    let revokedOwner: string | undefined
    const running = await startOAuth(undefined, undefined, undefined, (owner) => { revokedOwner = owner })
    try {
      const redirectUri = 'http://127.0.0.1:43210/callback'
      const clientId = await registerClient(running.issuer, redirectUri, ['authorization_code', 'refresh_token'])
      const verifier = randomBytes(32).toString('base64url')
      const authorization = await authorize({ issuer: running.issuer, resource: running.resource, clientId, redirectUri, verifier })
      const issued = await exchange({ issuer: running.issuer, resource: running.resource, clientId, redirectUri, code: authorization.code, verifier })
      expect(issued.status).toBe(200)
      const original = await issued.json() as { access_token: string; refresh_token: string }
      const principal = running.oauth.getAccessTokenPrincipal(original.access_token)!
      const secondVerifier = randomBytes(32).toString('base64url')
      const secondAuthorization = await authorize({ issuer: running.issuer, resource: running.resource, clientId, redirectUri, verifier: secondVerifier })
      const secondIssued = await exchange({ issuer: running.issuer, resource: running.resource, clientId, redirectUri, code: secondAuthorization.code, verifier: secondVerifier })
      expect(secondIssued.status).toBe(200)
      const second = await secondIssued.json() as { access_token: string; refresh_token: string }
      const secondPrincipal = running.oauth.getAccessTokenPrincipal(second.access_token)!
      expect(secondPrincipal).not.toBe(principal)
      const rotatedResponse = await fetch(`${running.issuer}/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'refresh_token', client_id: clientId, refresh_token: original.refresh_token, resource: running.resource }),
      })
      expect(rotatedResponse.status).toBe(200)
      const rotated = await rotatedResponse.json() as { access_token: string; refresh_token: string }

      const revoke = (token: string, presentedClientId = clientId) => fetch(`${running.issuer}/oauth/revoke`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token, client_id: presentedClientId, token_type_hint: 'refresh_token' }),
      })
      expect((await revoke(rotated.refresh_token)).status).toBe(200)
      expect(running.oauth.validateAccessToken(original.access_token)).toBe(false)
      expect(running.oauth.validateAccessToken(rotated.access_token)).toBe(false)
      expect(running.oauth.isAccessTokenPrincipalActive(principal)).toBe(false)
      expect(revokedOwner).toBe(principal)
      expect(running.oauth.validateAccessToken(second.access_token)).toBe(true)
      expect(running.oauth.isAccessTokenPrincipalActive(secondPrincipal)).toBe(true)
      const secondRefresh = await fetch(`${running.issuer}/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'refresh_token', client_id: clientId, refresh_token: second.refresh_token, resource: running.resource }),
      })
      expect(secondRefresh.status).toBe(200)
      expect((await revoke('unknown-random-token')).status).toBe(200)
      expect((await revoke(rotated.access_token, 'unknown-client')).status).toBe(401)
    } finally {
      await running.close()
    }
  })

  it('migrates legacy v1 client-wide tokens before granting per-authorization identity', async () => {
    const first = await startOAuth()
    const redirectUri = 'http://127.0.0.1:43210/callback'
    const clientId = await registerClient(first.issuer, redirectUri, ['authorization_code', 'refresh_token'])
    const registry = first.clientStorePath
    const stableIssuer = first.issuer
    const resource = first.resource
    const legacyAccessToken = randomBytes(32).toString('base64url')
    const legacyRefreshToken = randomBytes(32).toString('base64url')
    await first.close()
    writeFileSync(join(dirname(registry), 'oauth-tokens.json'), JSON.stringify({
      version: 1,
      issuer: stableIssuer,
      resource,
      accessTokens: [[legacyAccessToken, { clientId, resource, expiresAt: Date.now() + 60 * 60_000 }]],
      refreshTokens: [[legacyRefreshToken, { clientId, resource, expiresAt: Date.now() + 30 * 24 * 60 * 60_000 }]],
    }))

    const revokedOwners: string[] = []
    const restarted = await startOAuth(registry, undefined, stableIssuer, (owner) => { revokedOwners.push(owner) })
    try {
      await restarted.oauth.prepare()
      const legacyPrincipal = restarted.oauth.getAccessTokenPrincipal(legacyAccessToken)!
      expect(legacyPrincipal).toMatch(/^oauth:[a-f0-9]{64}$/)
      const rotatedResponse = await fetch(`${restarted.issuer}/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'refresh_token', client_id: clientId, refresh_token: legacyRefreshToken, resource }),
      })
      expect(rotatedResponse.status).toBe(200)
      const rotated = await rotatedResponse.json() as { access_token: string; refresh_token: string }
      const principal = restarted.oauth.getAccessTokenPrincipal(rotated.access_token)!
      expect(principal).toMatch(/^oauth-grant:[a-f0-9]{64}$/)
      expect(restarted.oauth.validateAccessToken(legacyAccessToken)).toBe(false)
      expect(restarted.oauth.isAccessTokenPrincipalActive(legacyPrincipal)).toBe(false)
      expect(revokedOwners).toContain(legacyPrincipal)

      const replay = await fetch(`${restarted.issuer}/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'refresh_token', client_id: clientId, refresh_token: legacyRefreshToken, resource }),
      })
      expect(replay.status).toBe(200)
      const replayed = await replay.json() as { access_token: string }
      expect(replayed.access_token).toBe(rotated.access_token)
      expect(restarted.oauth.validateAccessToken(rotated.access_token)).toBe(true)
      expect(restarted.oauth.isAccessTokenPrincipalActive(principal)).toBe(true)
    } finally {
      await restarted.close()
    }
  })

  it('fails closed on startup when a revocation barrier survived a crash', async () => {
    const first = await startOAuth()
    const redirectUri = 'http://127.0.0.1:43210/callback'
    const clientId = await registerClient(first.issuer, redirectUri, ['authorization_code', 'refresh_token'])
    const verifier = randomBytes(32).toString('base64url')
    const authorization = await authorize({ issuer: first.issuer, resource: first.resource, clientId, redirectUri, verifier })
    const issued = await exchange({ issuer: first.issuer, resource: first.resource, clientId, redirectUri, code: authorization.code, verifier })
    expect(issued.status).toBe(200)
    const token = await issued.json() as { access_token: string }
    const registry = first.clientStorePath
    const stableIssuer = first.issuer
    await first.close()

    const barrierPath = `${join(dirname(registry), 'oauth-tokens.json')}.revocation-barrier`
    writeFileSync(barrierPath, '{"version":1,"action":"clear-oauth-token-store-on-restart"}\n')
    const restarted = await startOAuth(registry, undefined, stableIssuer)
    try {
      await restarted.oauth.prepare()
      expect(restarted.oauth.validateAccessToken(token.access_token)).toBe(false)
      const persisted = JSON.parse(readFileSync(join(dirname(registry), 'oauth-tokens.json'), 'utf8')) as {
        accessTokens: unknown[]; refreshTokens: unknown[]
      }
      expect(persisted.accessTokens).toHaveLength(0)
      expect(persisted.refreshTokens).toHaveLength(0)
      expect(() => readFileSync(barrierPath)).toThrow()
    } finally {
      await restarted.close()
    }
  })

  it('keeps a durable revocation barrier when token-store persistence fails', async () => {
    const first = await startOAuth()
    const redirectUri = 'http://127.0.0.1:43210/callback'
    const clientId = await registerClient(first.issuer, redirectUri, ['authorization_code', 'refresh_token'])
    const verifier = randomBytes(32).toString('base64url')
    const authorization = await authorize({ issuer: first.issuer, resource: first.resource, clientId, redirectUri, verifier })
    const issued = await exchange({ issuer: first.issuer, resource: first.resource, clientId, redirectUri, code: authorization.code, verifier })
    expect(issued.status).toBe(200)
    const original = await issued.json() as { access_token: string; refresh_token: string }
    const registry = first.clientStorePath
    const stableIssuer = first.issuer
    const tokenStorePath = join(dirname(registry), 'oauth-tokens.json')
    const previousStore = readFileSync(tokenStorePath)

    rmSync(tokenStorePath)
    mkdirSync(tokenStorePath)
    const revoke = await fetch(`${first.issuer}/oauth/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: original.refresh_token, client_id: clientId }),
    })
    expect(revoke.status).toBe(503)
    const barrierPath = `${tokenStorePath}.revocation-barrier`
    expect(readFileSync(barrierPath, 'utf8')).toContain('clear-oauth-token-store-on-restart')
    expect(first.oauth.validateAccessToken(original.access_token)).toBe(false)
    await first.close()

    rmSync(tokenStorePath, { recursive: true })
    writeFileSync(tokenStorePath, previousStore)
    const restarted = await startOAuth(registry, undefined, stableIssuer)
    try {
      await restarted.oauth.prepare()
      expect(restarted.oauth.validateAccessToken(original.access_token)).toBe(false)
      const persisted = JSON.parse(readFileSync(tokenStorePath, 'utf8')) as {
        accessTokens: unknown[]; refreshTokens: unknown[]
      }
      expect(persisted.accessTokens).toHaveLength(0)
      expect(persisted.refreshTokens).toHaveLength(0)
      expect(() => readFileSync(barrierPath)).toThrow()
    } finally {
      await restarted.close()
    }
  })

  it('fails closed when a version 2 token store omits revocation state', async () => {
    const first = await startOAuth()
    const registry = first.clientStorePath
    const stableIssuer = first.issuer
    const resource = first.resource
    await first.close()
    writeFileSync(join(dirname(registry), 'oauth-tokens.json'), JSON.stringify({
      version: 2,
      issuer: stableIssuer,
      resource,
      accessTokens: [],
      refreshTokens: [],
    }))

    const restarted = await startOAuth(registry, undefined, stableIssuer)
    try {
      await expect(restarted.oauth.prepare()).rejects.toThrow(/invalid version 2 revocation state/)
    } finally {
      await restarted.close()
    }
  })

  it('publishes MCP resource and authorization-server metadata', async () => {
    const running = await startOAuth()
    try {
      const resource = await fetch(`${running.issuer}/.well-known/oauth-protected-resource/mcp`)
      expect(resource.status).toBe(200)
      expect(await resource.json()).toEqual({
        resource: running.resource,
        authorization_servers: [running.issuer],
        bearer_methods_supported: ['header'],
        scopes_supported: [],
      })

      const metadata = await fetch(`${running.issuer}/.well-known/oauth-authorization-server`)
      expect(metadata.status).toBe(200)
      expect(await metadata.json()).toMatchObject({
        issuer: running.issuer,
        authorization_endpoint: `${running.issuer}/oauth/authorize`,
        token_endpoint: `${running.issuer}/oauth/token`,
        registration_endpoint: `${running.issuer}/oauth/register`,
        revocation_endpoint: `${running.issuer}/oauth/revoke`,
        revocation_endpoint_auth_methods_supported: ['none'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
        client_id_metadata_document_supported: true,
      })
    } finally {
      await running.close()
    }
  })

  it('keeps the consent transaction usable after a rejected password attempt', async () => {
    const running = await startOAuth()
    try {
      const redirectUri = 'http://127.0.0.1:43210/callback'
      const clientId = await registerClient(running.issuer, redirectUri)
      const verifier = randomBytes(32).toString('base64url')
      const challenge = createHash('sha256').update(verifier).digest('base64url')
      const query = new URLSearchParams({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: redirectUri,
        state: randomBytes(18).toString('base64url'),
        code_challenge: challenge,
        code_challenge_method: 'S256',
        resource: running.resource,
      })
      const page = await fetch(`${running.issuer}/oauth/authorize?${query}`)
      const pageBody = await page.text()
      expect(page.status, pageBody).toBe(200)
      expect(page.headers.get('content-security-policy')).toContain("form-action 'self' " + running.issuer)
      const nonce = /name="nonce" value="([^"]+)"/.exec(pageBody)?.[1]
      expect(nonce).toBeTruthy()

      const submit = (password: string) => fetch(`${running.issuer}/oauth/authorize`, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          origin: running.issuer,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({ nonce: nonce!, password, consent: 'yes' }),
      })

      const rejected = await submit('incorrect-password')
      expect(rejected.status).toBe(401)
      expect(await rejected.text()).toContain('The token was not accepted or consent was not granted.')

      const approved = await submit('operator-secret-for-tests')
      expect(approved.status).toBe(200)
      const successPage = await approved.text()
      expect(successPage).toContain('window.location.replace(callbackUrl)')
      expect(successPage).toContain('Continue to client')
      expect(approved.headers.get('content-security-policy')).toMatch(/script-src 'nonce-[A-Za-z0-9_-]+'/)
    } finally {
      await running.close()
    }
  })

  it('completes dynamic registration, consent, PKCE exchange and resource-bound bearer validation', async () => {
    const running = await startOAuth()
    try {
      const redirectUri = 'http://127.0.0.1:43210/callback'
      const clientId = await registerClient(running.issuer, redirectUri)
      const verifier = randomBytes(32).toString('base64url')
      const { code } = await authorize({
        issuer: running.issuer,
        resource: running.resource,
        clientId,
        redirectUri,
        verifier,
      })
      const response = await exchange({
        issuer: running.issuer,
        resource: running.resource,
        clientId,
        redirectUri,
        code,
        verifier,
      })
      expect(response.status).toBe(200)
      const token = await response.json() as { access_token: string; token_type: string; expires_in: number }
      expect(token.token_type).toBe('Bearer')
      expect(token.expires_in).toBe(3600)
      expect(token.access_token).toMatch(/^[A-Za-z0-9_-]{40,}$/)
      expect(running.oauth.validateAccessToken(token.access_token)).toBe(true)
      expect(running.oauth.validateAccessToken('not-a-token')).toBe(false)

      const replay = await exchange({
        issuer: running.issuer,
        resource: running.resource,
        clientId,
        redirectUri,
        code,
        verifier,
      })
      expect(replay.status).toBe(400)
      expect(await replay.json()).toMatchObject({ error: 'invalid_grant' })
    } finally {
      await running.close()
    }
  })

  it('retains dynamic client registrations across a DSH restart', async () => {
    const first = await startOAuth()
    const redirectUri = 'http://127.0.0.1:43210/callback'
    const clientId = await registerClient(first.issuer, redirectUri)
    const registry = first.clientStorePath
    expect(JSON.parse(readFileSync(registry, 'utf8'))).toHaveLength(1)
    await first.close()

    const restarted = await startOAuth(registry)
    try {
      const verifier = randomBytes(32).toString('base64url')
      const { code } = await authorize({
        issuer: restarted.issuer,
        resource: restarted.resource,
        clientId,
        redirectUri,
        verifier,
      })
      const response = await exchange({
        issuer: restarted.issuer,
        resource: restarted.resource,
        clientId,
        redirectUri,
        code,
        verifier,
      })
      expect(response.status).toBe(200)
    } finally {
      await restarted.close()
    }
  })

  it('retains access and refresh tokens across a DSH restart', async () => {
    const first = await startOAuth()
    const redirectUri = 'http://127.0.0.1:43210/callback'
    const clientId = await registerClient(first.issuer, redirectUri, ['authorization_code', 'refresh_token'])
    const verifier = randomBytes(32).toString('base64url')
    const { code } = await authorize({
      issuer: first.issuer,
      resource: first.resource,
      clientId,
      redirectUri,
      verifier,
    })
    const issued = await exchange({
      issuer: first.issuer,
      resource: first.resource,
      clientId,
      redirectUri,
      code,
      verifier,
    })
    expect(issued.status).toBe(200)
    const original = await issued.json() as { access_token: string; refresh_token: string }
    expect(first.oauth.validateAccessToken(original.access_token)).toBe(true)
    const principal = first.oauth.getAccessTokenPrincipal(original.access_token)
    expect(principal).toMatch(/^oauth-grant:[a-f0-9]{64}$/)
    const registry = first.clientStorePath
    const stableIssuer = first.issuer
    await first.close()

    const restarted = await startOAuth(registry, undefined, stableIssuer)
    try {
      // Any request passes through the startup loader before the synchronous
      // MCP bearer-token validator is reached.
      const metadata = await fetch(`${restarted.issuer}/.well-known/oauth-authorization-server`)
      expect(metadata.status).toBe(200)
      expect(restarted.oauth.validateAccessToken(original.access_token)).toBe(true)
      expect(restarted.oauth.getAccessTokenPrincipal(original.access_token)).toBe(principal)

      const refreshed = await fetch(`${restarted.issuer}/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: clientId,
          refresh_token: original.refresh_token,
          resource: restarted.resource,
        }),
      })
      expect(refreshed.status).toBe(200)
      const rotated = await refreshed.json() as { access_token: string; refresh_token: string }
      expect(restarted.oauth.validateAccessToken(rotated.access_token)).toBe(true)
      expect(restarted.oauth.getAccessTokenPrincipal(rotated.access_token)).toBe(principal)
    } finally {
      await restarted.close()
    }
  })

  it('rejects unsafe redirect URIs and invalid PKCE proofs', async () => {
    const running = await startOAuth()
    try {
      const unsafe = await fetch(`${running.issuer}/oauth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ redirect_uris: ['http://example.com/callback'] }),
      })
      expect(unsafe.status).toBe(400)

      const redirectUri = 'http://127.0.0.1:43210/callback'
      const clientId = await registerClient(running.issuer, redirectUri)
      const verifier = randomBytes(32).toString('base64url')
      const { code } = await authorize({
        issuer: running.issuer,
        resource: running.resource,
        clientId,
        redirectUri,
        verifier,
      })
      const response = await exchange({
        issuer: running.issuer,
        resource: running.resource,
        clientId,
        redirectUri,
        code,
        verifier: randomBytes(32).toString('base64url'),
      })
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({ error: 'invalid_grant' })
    } finally {
      await running.close()
    }
  })

  it('uses configured HTTPS proxies while respecting no-proxy patterns', () => {
    const environment = {
      HTTPS_PROXY: 'http://127.0.0.1:7890',
      NO_PROXY: 'localhost,127.*,*.local,<local>',
    }
    expect(shouldUseCimdProxy('chatgpt.com', environment)).toBe(true)
    expect(shouldUseCimdProxy('localhost', environment)).toBe(false)
    expect(shouldUseCimdProxy('127.0.0.1', environment)).toBe(false)
    expect(shouldUseCimdProxy('service.local', environment)).toBe(false)
    expect(shouldUseCimdProxy('internal-host', environment)).toBe(false)
    expect(shouldUseCimdProxy('api.example.com', {
      HTTPS_PROXY: 'http://127.0.0.1:7890',
      NO_PROXY: '.example.com',
    })).toBe(false)
    expect(shouldUseCimdProxy('chatgpt.com', {})).toBe(false)
  })

  it('narrows foreign CIMD grants while rejecting private fetch targets', () => {
    const clientId = 'https://client.example/.well-known/oauth-client'
    const client = validateCimdClientDocument(clientId, {
      client_id: clientId,
      client_name: 'ChatGPT MCP client',
      redirect_uris: ['http://127.0.0.1:43210/callback'],
      grant_types: ['authorization_code', 'refresh_token', 'urn:ietf:params:oauth:grant-type:jwt-bearer'],
      response_types: ['code', 'token'],
      token_endpoint_auth_methods_supported: ['none', 'private_key_jwt'],
      token_endpoint_auth_method: 'private_key_jwt',
    })
    expect(client.grantTypes).toEqual(['authorization_code', 'refresh_token'])
    expect(client.clientName).toBe('ChatGPT MCP client')
    expect(isPublicCimdAddress('127.0.0.1')).toBe(false)
    expect(isPublicCimdAddress('169.254.169.254')).toBe(false)
    expect(isPublicCimdAddress('8.8.8.8')).toBe(true)
    expect(isPublicCimdAddress('::1')).toBe(false)
    expect(isPublicCimdAddress('fe80::1')).toBe(false)
    expect(isPublicCimdAddress('fc00::1')).toBe(false)
    expect(isPublicCimdAddress('2001:4860:4860::8888')).toBe(true)
    expect(isPublicCimdAddress('2001::4b7e:7ca2')).toBe(true)
    expect(isPublicCimdAddress('::ffff:8.8.8.8')).toBe(false)
    expect(isPublicCimdAddress('0:0:0:0:0:ffff:808:808')).toBe(false)
    expect(() => validateCimdClientDocument(clientId, {
      client_id: 'https://other.example/client',
      redirect_uris: ['http://127.0.0.1/callback'],
    })).toThrow(/does not match/)
    expect(() => validateCimdClientDocument('http://client.example/client', {
      client_id: 'http://client.example/client',
      redirect_uris: ['http://127.0.0.1/callback'],
    })).toThrow(/invalid CIMD client_id URL/)
    expect(() => validateCimdClientDocument(clientId, {
      client_id: clientId,
      redirect_uris: ['https://user:pass@example.com/callback'],
    })).toThrow(/redirect_uris/)
    expect(() => validateCimdClientDocument(clientId, {
      client_id: clientId,
      redirect_uris: ['http://127.0.0.1/callback'],
      token_endpoint_auth_methods_supported: ['private_key_jwt'],
      token_endpoint_auth_method: 'private_key_jwt',
    })).toThrow(/no common token endpoint auth method/)
  })

  it('authorizes CIMD URL client IDs and exchanges/rotates refresh tokens', async () => {
    const clientId = 'https://chatgpt.com/oauth/client.json'
    const redirectUri = 'https://chatgpt.com/connector_platform_oauth_redirect'
    const document = {
      client_id: clientId,
      client_uri: 'https://chatgpt.com/',
      client_name: 'ChatGPT',
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token', 'urn:ietf:params:oauth:grant-type:jwt-bearer'],
      response_types: ['code'],
      token_endpoint_auth_methods_supported: ['none', 'private_key_jwt'],
      token_endpoint_auth_method: 'private_key_jwt',
      token_endpoint_auth_signing_alg: 'RS256',
      jwks_uri: 'https://chatgpt.com/oauth/jwks.json',
    }
    const running = await startOAuth(undefined, async (requestedClientId) =>
      validateCimdClientDocument(requestedClientId, document))
    try {
      const verifier = randomBytes(32).toString('base64url')
      const { code } = await authorize({
        issuer: running.issuer,
        resource: running.resource,
        clientId,
        redirectUri,
        verifier,
      })
      const response = await exchange({
        issuer: running.issuer,
        resource: running.resource,
        clientId,
        redirectUri,
        code,
        verifier,
      })
      expect(response.status).toBe(200)
      const token = await response.json() as { access_token: string; refresh_token: string }
      expect(token.access_token).toBeTruthy()
      expect(token.refresh_token).toBeTruthy()
      expect(running.oauth.validateAccessToken(token.access_token)).toBe(true)

      const refreshed = await fetch(`${running.issuer}/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: clientId,
          refresh_token: token.refresh_token,
          resource: running.resource,
        }),
      })
      expect(refreshed.status).toBe(200)
      const rotated = await refreshed.json() as { access_token: string; refresh_token: string }
      expect(rotated.access_token).not.toBe(token.access_token)
      expect(rotated.refresh_token).toBeTruthy()
      expect(rotated.refresh_token).not.toBe(token.refresh_token)
      expect(running.oauth.validateAccessToken(rotated.access_token)).toBe(true)

      const realNow = Date.now
      Date.now = () => realNow() + 11_000
      const replay = await fetch(`${running.issuer}/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: clientId,
          refresh_token: token.refresh_token,
          resource: running.resource,
        }),
      })
      Date.now = realNow
      expect(replay.status).toBe(400)
      expect(await replay.json()).toMatchObject({ error: 'invalid_grant' })
    } finally {
      await running.close()
    }
  })

  it('accepts authorization_code plus refresh_token in DCR registration', async () => {
    const running = await startOAuth()
    try {
      const redirectUri = 'http://127.0.0.1:43210/callback'
      const clientId = await registerClient(running.issuer, redirectUri, ['authorization_code', 'refresh_token'])
      const verifier = randomBytes(32).toString('base64url')
      const { code } = await authorize({
        issuer: running.issuer,
        resource: running.resource,
        clientId,
        redirectUri,
        verifier,
      })
      const response = await exchange({
        issuer: running.issuer,
        resource: running.resource,
        clientId,
        redirectUri,
        code,
        verifier,
      })
      expect(response.status).toBe(200)
      const token = await response.json() as { refresh_token?: string }
      expect(token.refresh_token).toBeTruthy()
    } finally {
      await running.close()
    }
  })

  it('does not accept the fixed API key as the OAuth administrator password', async () => {
    const running = await startOAuth()
    try {
      const redirectUri = 'http://127.0.0.1:43210/callback'
      const clientId = await registerClient(running.issuer, redirectUri)
      const verifier = randomBytes(32).toString('base64url')
      const challenge = createHash('sha256').update(verifier).digest('base64url')
      const query = new URLSearchParams({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: redirectUri,
        state: randomBytes(18).toString('base64url'),
        code_challenge: challenge,
        code_challenge_method: 'S256',
        resource: running.resource,
      })
      const page = await fetch(`${running.issuer}/oauth/authorize?${query}`)
      expect(page.status).toBe(200)
      const nonce = /name=\"nonce\" value=\"([^\"]+)\"/.exec(await page.text())?.[1]
      expect(nonce).toBeTruthy()
      const approval = await fetch(`${running.issuer}/oauth/authorize`, {
        method: 'POST',
        headers: { origin: running.issuer, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ nonce: nonce!, password: running.config.auth.token, consent: 'yes' }),
      })
      expect(approval.status).toBe(401)
    } finally {
      await running.close()
    }
  })

  it('removes OAuth access when the switch is turned off', async () => {
    const running = await startOAuth()
    try {
      const redirectUri = 'http://127.0.0.1:43210/callback'
      const clientId = await registerClient(running.issuer, redirectUri)
      const verifier = randomBytes(32).toString('base64url')
      const { code } = await authorize({
        issuer: running.issuer,
        resource: running.resource,
        clientId,
        redirectUri,
        verifier,
      })
      const response = await exchange({
        issuer: running.issuer,
        resource: running.resource,
        clientId,
        redirectUri,
        code,
        verifier,
      })
      const token = await response.json() as { access_token: string }
      expect(running.oauth.validateAccessToken(token.access_token)).toBe(true)

      running.config.oauth.enabled = false
      running.oauth.syncConfig()
      running.config.oauth.enabled = true
      running.oauth.syncConfig()
      expect(running.oauth.validateAccessToken(token.access_token)).toBe(false)
      running.config.oauth.enabled = false
      const metadata = await fetch(`${running.issuer}/.well-known/oauth-authorization-server`)
      expect(metadata.status).toBe(404)
    } finally {
      await running.close()
    }
  })
})
