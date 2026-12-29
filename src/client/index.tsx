/**
 * The browser half.
 *
 * Contributes one entry to the main chat sidebar and one cell to this bundle's
 * own page on the Plugins page. It holds no state of its own: both surfaces render
 * from the same shared configuration form the Host entry reads, so what either
 * shows is what the endpoint will use on its next request — and a write from one
 * is visible in the other.
 *
 * @module dsh-mcp-server-pro/client
 */

import type { Config } from '../config.js'
import { EVENTS_TEST_ROUTE, STATUS_ROUTE, type EndpointStatus, type EventsTestResult } from '../status.js'
import type { ClientContext } from './contract.js'
import { NS, en, zh } from './locales.js'
import { McpSection, type SectionProps, type SectionStore } from './section.js'
import './styles.js'

/**
 * Cordis service names this bundle needs before it can register.
 *
 * These are *services*, not packages — a separate list from any
 * `dsh.client.inject` of package names. `configForms` builds the shared settings
 * data layer; `layout` owns the host's main-area panel selection and is used by
 * the page's return-to-session action.
 */
export const inject = ['slots', 'locale', 'configForms', 'layout']

/**
 * The Host plugin entry id whose configuration this page edits.
 *
 * `SettingsForms.describe()` keys a form by `entry.options.id`, which for this
 * plugin is its Loader row id — the bare package name. Spelled here rather than
 * imported from `../settings.js`, because a browser bundle must not pull the Host
 * half (and schemastery with it) into the page; the test suite asserts the two
 * spellings agree.
 */
const SETTINGS_ENTRY = 'dsh-mcp-server-pro'

/** Where the generated token lives, when the host has not told us otherwise. */
const FALLBACK_TOKEN_FILE = '~/.dsh/dsh-mcp-server-pro/token'

/**
 * The Plugins page's keyed seat for a bundle's own configuration.
 *
 * The page dispatches it with `entryKey = pkg.name` and `view: 'page'` under the
 * bundle's description (`ui-plugin-manager/src/client/PluginManagerPage.tsx`, the
 * bundle detail's `data-plugin-config` section). It appears only for a bundle
 * whose package name is registered here, which is what makes the Plugins page a
 * second door onto the same settings instead of a second copy of them.
 */
const BUNDLE_CONFIG_SLOT = 'plugins.bundle.config'

/**
 * Build the bound store over the Host entry's shared configuration form.
 * @param ctx - the browser plugin context.
 */
function buildStore(ctx: ClientContext): SectionStore {
  const form = ctx.configForms.get<Config>(SETTINGS_ENTRY)
  // The form's own snapshot carries no secret slots: the literal never crosses
  // the settings wire, and "is one set?" is answered by the describe mirror
  // instead. The panel reads the live value from the host's status route when it
  // needs to hand one out (the Copy button); see `section.tsx`.
  const mirror = ctx.configForms.describe()

  return {
    subscribe: (listener) => form.subscribe(listener),
    getSnapshot: () => form.getSnapshot(),
    mutate: async (ops, revision) => {
      // The Host answers with a boolean; the section's contract is a rejection,
      // so a refused write has to become one for the panel to report it.
      if (!(await form.mutate(ops, revision))) {
        throw new Error('dsh-mcp-server-pro: the host refused the settings write')
      }
    },
    secretIsSet: (path) => {
      const view = mirror.getSnapshot().view
      const namespace = view?.namespaces.find((entry) => entry.ns === SETTINGS_ENTRY)
      return namespace?.secrets.some((secret) => secret.path.join('.') === path && secret.set) ?? false
    },
    readStatus: async () => {
      try {
        const response = await fetch(STATUS_ROUTE, { headers: { accept: 'application/json' } })
        if (!response.ok) return undefined
        return (await response.json()) as EndpointStatus
      } catch {
        // A host that mounts no status route is not an error worth rendering:
        // the configuration half of the panel is fully functional without it.
        return undefined
      }
    },
    publishEventsTest: async (sessionId, message) => {
      const response = await fetch(EVENTS_TEST_ROUTE, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId, message }),
      })
      const body = await response.text()
      let payload: EventsTestResult | { error?: string }
      try {
        payload = JSON.parse(body) as EventsTestResult | { error?: string }
      } catch {
        const detail = body.trim().slice(0, 300) || response.statusText || 'empty response'
        throw new Error(`MCP Events test API returned a non-JSON response (HTTP ${response.status}): ${detail}`)
      }
      if (!response.ok) throw new Error('error' in payload && payload.error ? payload.error : `HTTP ${response.status}`)
      return payload as EventsTestResult
    },
  }
}

/** The full page opened from the main chat sidebar. */
function McpMainPage(props: SectionProps) {
  return <McpSection {...props} heading />
}

/** The Plugins page's configuration cell also needs its own heading. */
function PluginsPageCell(props: SectionProps) {
  return <McpSection {...props} heading />
}

/** Brand mark used by the host's sidebar panel list. */
function McpPanelIcon({ size }: { size?: number }) {
  const edge = typeof size === 'number' && size > 0 ? size : 16
  return (
    <svg width={edge} height={edge} viewBox="0 0 512 512" aria-hidden="true">
      <defs>
        <linearGradient id="dsh-mcp-panel-gradient" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#22D3EE" />
          <stop offset=".52" stopColor="#2563EB" />
          <stop offset="1" stopColor="#5145CD" />
        </linearGradient>
      </defs>
      <circle cx="256" cy="256" r="256" fill="currentColor" opacity=".06" />
      <path fill="url(#dsh-mcp-panel-gradient)" d="M64 404V108Q64 76 96 76H139Q160 76 174 96L256 207 338 96Q352 76 373 76H416Q448 76 448 108V404Q448 436 416 436H386Q354 436 354 404V190L282 287Q272 301 256 301T230 287L158 190V404Q158 436 126 436H96Q64 436 64 404Z" />
      <g transform="translate(326 326)">
        <circle cx="76" cy="76" r="76" fill="#FFFFFF" opacity=".96" />
        <circle cx="76" cy="76" r="68" fill="#2563EB" opacity=".09" />
        <g fill="none" stroke="#1746A2" strokeWidth="9" strokeLinecap="round" strokeLinejoin="round">
          <rect x="37" y="39" width="78" height="31" rx="8" />
          <rect x="37" y="82" width="78" height="31" rx="8" />
          <path d="M49 54h2M49 97h2" />
          <path d="M67 54h34M67 97h34" strokeWidth="6" />
        </g>
      </g>
    </svg>
  )
}

/**
 * Mount the section.
 * @param ctx - the browser plugin context.
 */
export function apply(ctx: ClientContext): void {
  try {
    ctx.effect(() => {
      const offZh = ctx.locale.register(NS, 'zh', zh)
      const offEn = ctx.locale.register(NS, 'en', en)
      return () => {
        offZh()
        offEn()
      }
    }, 'dsh-mcp-server-pro: dictionaries')
  } catch (error) {
    // Dictionaries are a nicety; the section is the point. Losing one must not
    // cost the other, and the component falls back to readable built-in strings.
    console.warn('[dsh-mcp-server-pro] locale.register failed; falling back to built-in strings:', error)
  }

  const store = buildStore(ctx)
  // The host's layout service owns the main-area panel selection. Clearing the
  // selected panel restores the conversation without changing its session.
  const backToConversation = () => {
    const layout = ctx.get('layout')
    if (layout === null || typeof layout !== 'object') return
    const hostLayout = layout as { selectPanel?: (panel: null) => void }
    if (typeof hostLayout.selectPanel === 'function') hostLayout.selectPanel(null)
  }

  // The main chat sidebar has a dedicated panel-list slot. Its id must match the
  // key registered in `main`, otherwise the sidebar opens a missing panel.
  ctx.effect(
    () => ctx.configForms.whileServed([SETTINGS_ENTRY], () => {
      const offSidebar = ctx.slots.inject('sidebar.panellist', () => ctx.slots.register(
        {
          name: 'sidebar.panellist',
          id: 'dsh-mcp-server-pro',
          order: 2,
          label: () => ctx.locale.bind(NS)('nav'),
          locale: NS,
        },
        McpPanelIcon,
      ))
      const offMain = ctx.slots.inject('main', () => ctx.slots.register(
        {
          name: 'main',
          key: 'dsh-mcp-server-pro',
          locale: NS,
          inject: () => ({ store, tokenFile: FALLBACK_TOKEN_FILE, backToConversation }),
        },
        McpMainPage,
      ))
      return () => {
        offSidebar()
        offMain()
      }
    }),
    'dsh-mcp-server-pro: main chat sidebar panel',
  )

  // The same panel, on this bundle's page in the Plugins list, so changing a
  // setting no longer requires opening the settings panel. It is deliberately
  // the same `store`: one form and one snapshot back both doors, so a write made
  // in one is visible in the other without a reload. Gated identically on the
  // host serving the entry — a deployment that projects no form shows no cell,
  // and a namespace that stops being served withdraws both.
  ctx.effect(
    () => ctx.configForms.whileServed([SETTINGS_ENTRY], () => ctx.slots.inject(BUNDLE_CONFIG_SLOT, () => (
      ctx.slots.register(
        {
          name: BUNDLE_CONFIG_SLOT,
          key: SETTINGS_ENTRY,
          locale: NS,
          inject: () => ({ store, tokenFile: FALLBACK_TOKEN_FILE }),
        },
        PluginsPageCell,
      )
    ))),
    'dsh-mcp-server-pro: plugins-page configuration',
  )
}
