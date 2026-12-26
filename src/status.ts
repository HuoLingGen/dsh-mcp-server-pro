/**
 * The endpoint's observable state.
 *
 * Its own module so both the plugin entry (which owns the state) and the tool
 * layer (which reports it to a caller) can name the same shape without an
 * import cycle.
 */

/**
 * The read-only route the settings panel polls for live state.
 *
 * Shared by the host (which registers it) and the browser half (which fetches
 * it). It is registered on DSH's *connection* channel rather than on the raw
 * web server, so it sits behind DSH's own authorization: only a browser session
 * that already authenticated with DSH can read it.
 */
export const STATUS_ROUTE = '/api/dsh-mcp-server-pro/status'
/** DSH-authenticated POST route that publishes a real MCP Events test message. */
export const EVENTS_TEST_ROUTE = '/api/dsh-mcp-server-pro/events-test'

export interface EventsTestResult {
  readonly testId: string
  readonly sessionId: string
  readonly resourceUri: string
  readonly messageId: string
  readonly notification: 'notifications/resources/updated'
  readonly message: string
  readonly publishedAt: string
}

export type AgentToolCatalogSource = 'builtin' | 'plugin'
export type AgentToolCatalogGroupBy = 'provider' | 'directory' | 'namespace' | 'prefix' | 'plugin' | 'builtin' | 'unassigned'

export interface AgentToolNameIdentity {
  readonly source: AgentToolCatalogSource
  readonly groupBy: AgentToolCatalogGroupBy
  readonly groupKey: string
  readonly groupLabel: string
}

/** Infer a stable fallback group from the original DSH tool name. */
export function agentToolNameIdentity(name: string, sourceHint?: AgentToolCatalogSource): AgentToolNameIdentity {
  const normalizedName = name.replace(/^local@/, '')
  const localProviderBoundary = name.startsWith('local@') ? normalizedName.search(/[./]/) : -1
  const localProvider = localProviderBoundary > 0 ? normalizedName.slice(0, localProviderBoundary) : undefined
  const nameParts = normalizedName.split('__').map((part) => part.trim()).filter(Boolean)
  const prefixParts = nameParts.length > 1 ? nameParts.slice(0, -1) : []
  const isMcpTool = prefixParts[0]?.toLowerCase() === 'mcp'
  const source: AgentToolCatalogSource = name.startsWith('local@') || isMcpTool
    ? 'plugin'
    : sourceHint ?? 'builtin'

  let groupBy: AgentToolCatalogGroupBy
  let groupValue: string
  let groupLabel: string
  if (localProvider !== undefined) {
    groupBy = 'provider'
    groupValue = localProvider
    groupLabel = localProvider
  } else if (prefixParts.length > 0) {
    groupBy = 'prefix'
    groupValue = prefixParts.join('__')
    groupLabel = groupValue
  } else if (source === 'plugin') {
    groupBy = 'unassigned'
    groupValue = '未分组'
    groupLabel = '未分组'
  } else {
    groupBy = 'builtin'
    groupValue = 'builtin'
    groupLabel = ''
  }
  return { source, groupBy, groupKey: source + ':' + groupBy + ':' + groupValue, groupLabel }
}

/** One Agent tool as exposed in the settings catalogue. */
export interface AgentToolCatalogEntry {
  readonly name: string
  readonly description: string
  readonly source?: AgentToolCatalogSource
  readonly scopes: number
  /** Optional for compatibility with older status endpoints; the UI infers missing groups from name. */
  readonly groupBy?: AgentToolCatalogGroupBy
  /** Stable grouping identity; never used as the executable tool name. */
  readonly groupKey?: string
  /** Safe display label (directory paths are reduced to their final segment). */
  readonly groupLabel?: string
}

/** What the settings panel and `dsh_info` report about the live endpoint. */
export interface EndpointStatus {
  /** Whether the plugin-owned listener is currently accepting connections. */
  readonly listening: boolean
  /** The endpoint URL, or the URL that would be used once listening. */
  readonly url: string
  /** Whether the endpoint is also served through DSH's own web server. */
  readonly mountedOnWebServer: boolean
  /** Why it is not mounted yet (`mountOnWebServer` set but the service absent), when that is the case. */
  readonly mountNote?: string
  /** Why the last bind attempt failed, or `null`. */
  readonly error: string | null
  /** How the effective bearer token was obtained. */
  readonly tokenSource: string
  /**
   * The bearer token every request must present, so the panel can hand the user
   * a client snippet that works as pasted.
   *
   * This is the one place the literal is deliberately readable outside the host.
   * The alternative — the panel printing `<token>` — sends the user hunting
   * through `tokenFile` for a value the panel already knows, which is how a
   * working configuration turns into a support question. It is not a wider
   * disclosure: the route is inside DSH's authorization fence (see
   * {@link STATUS_ROUTE}), and whoever can read it can already drive this DSH,
   * read the same value out of the profile document, or call the endpoint.
   * `dsh_info` still reports only {@link tokenSource} — an MCP caller has
   * already authenticated with the token and echoing it would put a live
   * credential into every calling agent's transcript.
   */
  readonly token: string
  /** Effective OAuth consent-page password; readable only through the DSH-authenticated settings route. */
  readonly oauthAdminPassword: string
  /** Where the effective OAuth administrator password came from. */
  readonly oauthAdminPasswordSource: string
  /** Whether the settings namespace is registered (a provider was available). */
  readonly settingsRegistered: boolean
  /** Where the generated token lives, so the panel can point the user at it. */
  readonly tokenFile: string
  /** Which tool groups the current configuration advertises. */
  readonly enabledToolGroups: readonly string[]
  /** Union of tools registered in currently live Agent scopes, for the settings UI. */
  readonly agentToolCatalog?: {
    readonly tools: readonly AgentToolCatalogEntry[]
    readonly agentsScanned: number
  }
  /** Full host skill catalog for the settings blacklist editor; includes blocked skills. */
  readonly skillCatalog?: {
    readonly skills: readonly { readonly name: string; readonly description: string; readonly provider?: string; readonly source?: string }[]
    readonly complete: boolean
    readonly error?: string
  }
}
