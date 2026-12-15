import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { defaultConfig } from '../src/defaults.js'
import { createOAuthServer } from '../src/mcp/oauth.js'

const servers: Server[] = []
const storeDirectories: string[] = []

async function startOAuth(clientStorePath?: string): Promise<{
  issuer: string
  resource: string
  clientStorePath: string
  config: ReturnType<typeof defaultConfig>
  oauth: ReturnType<typeof createOAuthServer>
  close(): Promise<void>
}> {
  const config = defaultConfig()
  const storeDirectory = clientStorePath === undefined ? mkdtempSync(join(tmpdir(), 'dsh-as-mcp-oauth-')) : undefined
  if (storeDirectory !== undefined) storeDirectories.push(storeDirectory)
  const registryPath = clientStorePath ?? join(storeDirectory!, 'oauth-clients.json')
  const oauth = createOAuthServer({
    getConfig: () => config,
    getOperatorToken: () => 'operator-secret-for-tests',
    clientStorePath: registryPath,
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
  config.oauth.enabled = true
  config.oauth.issuer = issuer
  const resource = `${issuer}${config.http.path}`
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

async function registerClient(issuer: string, redirectUri = 'http://127.0.0.1:43210/callback'): Promise<string> {
  const response = await fetch(`${issuer}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'OAuth test client', redirect_uris: [redirectUri] }),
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
  expect(approved.status).toBe(302)
  const location = approved.headers.get('location')
  expect(location).toBeTruthy()
  const callback = new URL(location!)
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
        grant_types_supported: ['authorization_code'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
      })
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
