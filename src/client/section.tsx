import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'

import type { Config } from '../config.js'
import type { EventsTestResult } from '../status.js'
import { DEFAULT_AGENT_TOOLS } from '../defaults.js'
import type { AgentToolCatalogEntry, AgentToolCatalogGroupBy, EndpointStatus } from '../status.js'
import type { SettingsPathOp, SettingsScopeSnapshot } from './contract.js'
import { groupAgentTools } from './agent-tool-groups.js'
import { AGENT_TOOLS_MASTER_FIELD, GROUPS, OAUTH_ADMIN_PASSWORD_FIELD, formatList, parseNumberDraft, parseList, pathKey, readPath, type FieldSpec, type GroupSpec } from './fields.js'
import { ReadmeContent } from './readme.js'
import {
  CHANNEL_LAUNCH_COMMAND,
  clientSnippet,
  dialableEndpoint,
  endpointUrl,
  maskSecret,
  sourceLabel,
  stdioChannelSnippet,
  TOKEN_PLACEHOLDER,
} from './snippet.js'

/** Injected by `scripts/build-client.mjs` from package.json; absent when the source runs unbundled. */
declare const __DSH_MCP_SERVER_PRO_VERSION__: string | undefined

const PLUGIN_VERSION = typeof __DSH_MCP_SERVER_PRO_VERSION__ === 'string' ? __DSH_MCP_SERVER_PRO_VERSION__ : undefined

/** The bound settings namespace, as the section consumes it. */
export interface SectionStore {
  subscribe(listener: () => void): () => void
  getSnapshot(): SettingsScopeSnapshot<Config>
  mutate(ops: readonly SettingsPathOp[], revision?: number): Promise<void>
  /**
   * Whether a token is pinned, per the settings describe mirror. The settings
   * form never carries the literal; the live value the Copy button needs comes
   * from {@link SectionStore.readStatus}.
   */
  secretIsSet(path: string): boolean
  /** Live endpoint state, or `undefined` when the host route is not reachable. */
  readStatus(): Promise<EndpointStatus | undefined>
  publishEventsTest(sessionId: string, message: string): Promise<EventsTestResult>
}

/** Props the slot hands this component. */
export interface SectionProps {
  t(key: string): string
  store: SectionStore
  /** Where the generated token lives, for the copyable client configuration. */
  tokenFile: string
  /**
   * Draw a panel heading.
   *
   * The settings shell titles its pages through its own nav, so the
   * `settings.section` entry must not add a second one. The Plugins page renders
   * a bundle's configuration inside a bare `section.detailSection` that draws no
   * title at all, so that cell asks for one.
   */
  heading?: boolean
  /** Return from the full main-area panel to the conversation view. */
  backToConversation?: () => void
}

/**
 * Commit on blur, not on every keystroke.
 *
 * A settings write is a round trip through the host document, so writing per
 * character would queue a request per character. Holding a local draft also
 * means a value arriving from another surface cannot overwrite what the user is
 * currently typing.
 */
function DraftInput({
  value,
  disabled,
  placeholder,
  type,
  min,
  max,
  onCommit,
}: {
  value: string
  disabled: boolean
  placeholder?: string
  type: 'text' | 'number' | 'password'
  min?: number
  max?: number
  /** @returns `false` when the draft was not written and should be reset. */
  onCommit(next: string): boolean | void
}) {
  const [draft, setDraft] = useState(value)
  const editing = useRef(false)

  useEffect(() => {
    if (!editing.current) setDraft(value)
  }, [value])

  return (
    <input
      className="dshmcp_input"
      type={type}
      value={draft}
      disabled={disabled}
      {...(placeholder === undefined ? {} : { placeholder })}
      {...(min === undefined ? {} : { min })}
      {...(max === undefined ? {} : { max })}
      onFocus={() => {
        editing.current = true
      }}
      onChange={(event) => {
        setDraft(event.target.value)
      }}
      onBlur={() => {
        editing.current = false
        if (draft === value) return
        if (onCommit(draft) === false) {
          // A rejected draft must not linger: the field showed a value the host
          // never received. Reset to the last committed value.
          setDraft(value)
        }
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter') (event.target as HTMLInputElement).blur()
        if (event.key === 'Escape' && editing.current) {
          editing.current = false
          setDraft(value)
          ;(event.target as HTMLInputElement).blur()
        }
      }}
    />
  )
}

/** One labelled control. */
function FieldRow({
  t,
  field,
  value,
  disabled,
  onWrite,
}: {
  t(key: string): string
  field: FieldSpec
  value: unknown
  disabled: boolean
  onWrite(next: unknown): void
}) {
  const stacked = field.kind === 'text' || field.kind === 'number' || field.kind === 'list'
  return (
    <label className={`dshmcp_row${stacked ? ' dshmcp_rowStack' : ''}`} data-field={pathKey(field.path)}>
      <span className="dshmcp_rowMain">
        <span className="dshmcp_label">{t(field.label)}</span>
        {field.hint !== undefined && <span className="dshmcp_hint">{t(field.hint)}</span>}
      </span>
      <span className="dshmcp_control">
        {field.kind === 'toggle' && (
          <input
            className="dshmcp_check"
            type="checkbox"
            checked={value === true}
            disabled={disabled}
            onChange={(event) => {
              onWrite(event.target.checked)
            }}
          />
        )}
        {field.kind === 'list' && (
          // Comma-separated, editing a real `string[]` on the host. The joined
          // form is what `DraftInput` compares against, so an untouched field
          // writes nothing.
          <DraftInput
            type="text"
            value={formatList(value)}
            disabled={disabled}
            {...(field.placeholder === undefined ? {} : { placeholder: field.placeholder })}
            onCommit={(next) => {
              onWrite(parseList(next))
            }}
          />
        )}
        {(field.kind === 'text' || field.kind === 'number') && (
          <DraftInput
            type={field.kind === 'number' ? 'number' : 'text'}
            value={value === undefined || value === null ? '' : String(value)}
            disabled={disabled}
            {...(field.placeholder === undefined ? {} : { placeholder: field.placeholder })}
            {...(field.min === undefined ? {} : { min: field.min })}
            {...(field.max === undefined ? {} : { max: field.max })}
            onCommit={(next) => {
              if (field.kind === 'text') {
                onWrite(next)
                return
              }
              // A number input can hold an empty or half-typed value; neither is a
              // number the host would accept, so a draft like "1" on the way to
              // "1000" must not become a write — and the editor must not keep
              // showing a value that was never written.
              const parsed = parseNumberDraft(field, next)
              if (parsed === undefined) return false
              onWrite(parsed)
            }}
          />
        )}
        {field.kind === 'select' && (
          <select
            className="dshmcp_input"
            value={value === undefined || value === null ? '' : String(value)}
            disabled={disabled}
            onChange={(event) => {
              onWrite(event.target.value)
            }}
          >
            {(field.options ?? []).map((option) => (
              <option key={option.value} value={option.value}>
                {t(option.label)}
              </option>
            ))}
          </select>
        )}
      </span>
    </label>
  )
}

/** One titled group. */
function Group({
  t,
  group,
  value,
  disabled,
  onWrite,
  onBulkWrite,
}: {
  t(key: string): string
  group: GroupSpec
  value: unknown
  disabled: boolean
  onWrite(field: FieldSpec, next: unknown): void
  onBulkWrite?(enabled: boolean): void
}) {
  const supportsBulkToggle = group.fields.length > 0 && group.fields.every((field) => field.kind === 'toggle')
  return (
    <section className="dshmcp_group">
      <h3 className="dshmcp_groupTitle">{t(group.title)}</h3>
      <p className="dshmcp_groupDesc">{t(group.description)}</p>
      {supportsBulkToggle && onBulkWrite !== undefined && (
        <div className="dshmcp_control">
          <button className="dshmcp_btn" type="button" disabled={disabled} onClick={() => onBulkWrite(true)}>{t('group.tools.selectAll')}</button>
          <button className="dshmcp_btn" type="button" disabled={disabled} onClick={() => onBulkWrite(false)}>{t('group.tools.selectNone')}</button>
        </div>
      )}
      <div className="dshmcp_rows">
        {group.fields.map((field) => (
          <FieldRow
            key={pathKey(field.path)}
            t={t}
            field={field}
            value={readPath(value, field.path)}
            disabled={disabled}
            onWrite={(next) => {
              onWrite(field, next)
            }}
          />
        ))}
      </div>
    </section>
  )
}

/** The write-only token control. */
function TokenRow({
  t,
  field,
  isSet,
  copyValue,
  disabled,
  onWrite,
  onClear,
}: {
  t(key: string): string
  field: 'auth.token' | 'oauth.adminPassword'
  isSet: boolean
  copyValue?: string
  disabled: boolean
  onWrite(value: string): void
  onClear(): void
}) {
  const [draft, setDraft] = useState('')
  const key = field === 'auth.token' ? 'field.auth.token' : 'field.oauth.adminPassword'
  return (
    <label className="dshmcp_row dshmcp_rowStack" data-field={field}>
      <span className="dshmcp_rowMain">
        <span className="dshmcp_label">
          {t(key)}{' '}
          <span className={`dshmcp_badge${isSet ? ' dshmcp_badgeOk' : ''}`}>
            {isSet ? t(`${key}.set`) : t(`${key}.unset`)}
          </span>
        </span>
        <span className="dshmcp_hint">{t(`${key}.hint`)}</span>
      </span>
      <span className="dshmcp_control">
        <input
          className="dshmcp_input"
          type="password"
          value={draft}
          disabled={disabled}
          placeholder={t(`${key}.placeholder`)}
          autoComplete="off"
          onChange={(event) => {
            setDraft(event.target.value)
          }}
          onBlur={() => {
            // An empty box means "I did not type anything", never "clear it" —
            // clearing is its own button, because it cannot be undone from here.
            if (draft !== '') {
              onWrite(draft)
              setDraft('')
            }
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') (event.target as HTMLInputElement).blur()
          }}
        />
        {field === 'oauth.adminPassword' && isSet && (
          <>
            {copyValue !== undefined && <CopyButton t={t} text={copyValue} label={t(`${key}.copy`)} />}
            <button className="dshmcp_btn" type="button" disabled={disabled} onClick={onClear}>
              {t(`${key}.clear`)}
            </button>
          </>
        )}
        {field === 'auth.token' && isSet && (
          <button className="dshmcp_btn" type="button" disabled={disabled} onClick={onClear}>
            {t(`${key}.clear`)}
          </button>
        )}
      </span>
    </label>
  )
}

/** The read-only pane: where to point a client, and whether the endpoint is up. */
function ClientConfig({
  t,
  url,
  mounted,
  token,
  tokenSource,
  tokenFile,
  status,
  statusRead,
}: {
  t(key: string): string
  url: string
  mounted: boolean
  /** The live bearer token, or `undefined` while the host has not reported one. */
  token: string | undefined
  tokenSource: string | undefined
  tokenFile: string
  status: EndpointStatus | undefined
  statusRead: boolean
}) {
  const [copied, setCopied] = useState<'idle' | 'ok' | 'failed'>('idle')
  const [revealed, setRevealed] = useState(false)

  // Two renderings of one snippet. What is shown masks the token so a shared
  // screen does not leak it; what the button copies carries the real value, so
  // the pasted configuration works without a trip to the token file. Until the
  // host answers — or on a profile that mounts no status route — both fall back
  // to the placeholder rather than inventing a value.
  const known = token !== undefined && token !== ''
  const copyText = clientSnippet(url, known ? token : TOKEN_PLACEHOLDER)
  const shownText = clientSnippet(url, known ? (revealed ? token : maskSecret(token)) : TOKEN_PLACEHOLDER)
  const source = sourceLabel(t, tokenSource)

  return (
    <section className="dshmcp_group">
      <h3 className="dshmcp_groupTitle">{t('client.title')}</h3>
      <p className="dshmcp_groupDesc">{t('client.description')}</p>
      <pre className="dshmcp_code">{shownText}</pre>
      <div className="dshmcp_control">
        <button
          className="dshmcp_btn"
          type="button"
          onClick={() => {
            void navigator.clipboard
              .writeText(copyText)
              .then(() => {
                setCopied('ok')
              })
              .catch(() => {
                setCopied('failed')
              })
          }}
        >
          {copied === 'ok' ? t('client.copied') : copied === 'failed' ? t('client.copyFailed') : t('client.copy')}
        </button>
        {known && (
          <button
            className="dshmcp_btn"
            type="button"
            onClick={() => {
              setRevealed((on) => !on)
            }}
          >
            {revealed ? t('client.hide') : t('client.reveal')}
          </button>
        )}
        {statusRead && (
          <span className={`dshmcp_badge${status?.listening === true ? ' dshmcp_badgeOk' : ''}`}>
            {status?.listening === true ? t('client.listening') : t('client.notListening')}
          </span>
        )}
        {mounted && <span className="dshmcp_badge">{t('client.mounted')}</span>}
      </div>
      <p className="dshmcp_note">
        {t('client.tokenSourceLabel')}
        {source ?? t('client.tokenUnknown')}
      </p>
      {!known && (
        <p className="dshmcp_note">
          {t('client.tokenUnknownHint')} <code>{tokenFile}</code>
        </p>
      )}
      {status !== undefined && status.enabledToolGroups.length > 0 && (
        <p className="dshmcp_note">
          {t('client.toolsLabel')}
          {status.enabledToolGroups.join(', ')}
        </p>
      )}
      {status?.error != null && (
        <p className="dshmcp_error">
          {t('client.errorLabel')}
          {status.error}
        </p>
      )}
    </section>
  )
}

/** A copy-to-clipboard button that reports its own outcome. */
function CopyButton({ t, text, label }: { t(key: string): string; text: string; label?: string }) {
  const [copied, setCopied] = useState<'idle' | 'ok' | 'failed'>('idle')
  return (
    <button
      className="dshmcp_btn"
      type="button"
      onClick={() => {
        void navigator.clipboard
          .writeText(text)
          .then(() => {
            setCopied('ok')
          })
          .catch(() => {
            setCopied('failed')
          })
      }}
    >
      {copied === 'ok' ? t('client.copied') : copied === 'failed' ? t('client.copyFailed') : label ?? t('client.copy')}
    </button>
  )
}

/** A code block with its copy button; `shown` may differ from `copy` (a masked token). */
function CopyBlock({ t, shown, copy }: { t(key: string): string; shown: string; copy: string }) {
  return (
    <>
      <pre className="dshmcp_code">{shown}</pre>
      <div className="dshmcp_control">
        <CopyButton t={t} text={copy} />
      </div>
    </>
  )
}

/** The Claude Code stdio bridge (channel mode): the configuration and the launch command. */
function StdioChannelConfig({ t, url, token }: { t(key: string): string; url: string; token: string | undefined }) {
  const known = token !== undefined && token !== ''
  // Same rule as the HTTP snippet: shown masked, copied real, placeholder when unknown.
  const copyText = stdioChannelSnippet({ url, version: PLUGIN_VERSION, token: known ? token : undefined })
  const shownText = stdioChannelSnippet({ url, version: PLUGIN_VERSION, token: known ? maskSecret(token) : undefined })
  return (
    <section className="dshmcp_group">
      <h3 className="dshmcp_groupTitle">{t('client.stdio.title')}</h3>
      <p className="dshmcp_groupDesc">{t('client.stdio.description')}</p>
      <CopyBlock t={t} shown={shownText} copy={copyText} />
      <p className="dshmcp_note">{t('client.stdio.launchLabel')}</p>
      <CopyBlock t={t} shown={CHANNEL_LAUNCH_COMMAND} copy={CHANNEL_LAUNCH_COMMAND} />
      <p className="dshmcp_note">{t('client.stdio.note')}</p>
    </section>
  )
}

/**
 * The MCP section.
 *
 * Every control writes one path, and the snapshot it renders comes from the same
 * namespace the host registers — so what this panel shows is what the endpoint
 * will read on its next request, with no second copy to fall out of step.
 */
function agentToolGroupKindLabel(t: (key: string) => string, groupBy: AgentToolCatalogGroupBy): string {
  switch (groupBy) {
    case 'provider': return t('group.pluginCatalog.group.provider')
    case 'directory': return t('group.pluginCatalog.group.directory')
    case 'namespace': return t('group.pluginCatalog.group.namespace')
    case 'prefix': return t('group.pluginCatalog.group.prefix')
    case 'plugin': return t('group.pluginCatalog.group.plugin')
    case 'builtin': return t('group.pluginCatalog.group.builtin')
    case 'unassigned': return t('group.pluginCatalog.group.unassigned')
  }
}

/** Visual catalogue of built-in and plugin tools, grouped by observed source metadata or name prefix. */
function AgentToolCatalog({
  t, tools, agentsScanned, includePluginTools, blacklist, builtinAllow, builtinDeny,
  pluginAllow, pluginDeny, disabled, onModeChange, onBulkMode, onGroupBulkMode,
}: {
  t(key: string): string
  tools: readonly AgentToolCatalogEntry[]
  agentsScanned: number
  includePluginTools: boolean
  blacklist: boolean
  builtinAllow: readonly string[]
  builtinDeny: readonly string[]
  pluginAllow: readonly string[]
  pluginDeny: readonly string[]
  disabled: boolean
  onModeChange(name: string, source: 'builtin' | 'plugin', mode: 'default' | 'allow' | 'deny'): void
  onBulkMode(mode: 'allow' | 'deny' | 'recommended'): void
  onGroupBulkMode(names: readonly string[], source: 'builtin' | 'plugin', mode: 'allow' | 'deny'): void
}) {
  // Normalize names and legacy status payloads before applying the plugin visibility filter.
  const allGroups = groupAgentTools(tools)
  const groups = allGroups.filter((group) => group.source === 'builtin' || includePluginTools)
  const visible = groups.flatMap((group) => group.tools)
  const builtinNames = new Set([...DEFAULT_AGENT_TOOLS.allow, ...allGroups.filter((group) => group.source === 'builtin').flatMap((group) => group.tools.map((tool) => tool.name))])
  const defaultAllowList = DEFAULT_AGENT_TOOLS.allow.length === builtinAllow.length
    && DEFAULT_AGENT_TOOLS.allow.every((name) => builtinAllow.includes(name))
  return (
    <section className="dshmcp_group">
      <h3 className="dshmcp_groupTitle">{t('group.agentTools.title')}</h3>
      <p className="dshmcp_groupDesc">{t('group.pluginCatalog.description')}</p>
      {agentsScanned === 0 && <p className="dshmcp_note">{t('group.pluginCatalog.noAgents')}</p>}
      {agentsScanned > 0 && visible.length === 0 && <p className="dshmcp_note">{t(includePluginTools ? 'group.pluginCatalog.empty' : 'group.pluginCatalog.disabled')}</p>}
      {visible.length > 0 && (
        <div className="dshmcp_control">
          <button className="dshmcp_btn" type="button" disabled={disabled} onClick={() => onBulkMode('allow')}>{t('group.pluginCatalog.enableAll')}</button>
          <button className="dshmcp_btn" type="button" disabled={disabled} onClick={() => onBulkMode('deny')}>{t('group.pluginCatalog.disableAll')}</button>
          <button className="dshmcp_btn" type="button" disabled={disabled} onClick={() => onBulkMode('recommended')}>{t('group.pluginCatalog.enableRecommended')}</button>
          <span className="dshmcp_hint">{t('group.pluginCatalog.bulkHint')}</span>
        </div>
      )}
      {groups.map((group) => (
        <div className="dshmcp_group" key={group.key}>
          <div className="dshmcp_control">
            <strong className="dshmcp_label">
              {agentToolGroupKindLabel(t, group.groupBy)}{group.label === '' ? '' : ' · ' + group.label} ({group.tools.length})
            </strong>
            <button className="dshmcp_btn" type="button" disabled={disabled} onClick={() => onGroupBulkMode(group.tools.map((tool) => tool.name), group.source, 'allow')}>{t('group.pluginCatalog.enableGroup')}</button>
            <button className="dshmcp_btn" type="button" disabled={disabled} onClick={() => onGroupBulkMode(group.tools.map((tool) => tool.name), group.source, 'deny')}>{t('group.pluginCatalog.disableGroup')}</button>
          </div>
          <div className="dshmcp_rows">
            {group.tools.map((tool) => {
              const plugin = tool.source === 'plugin'
              const recommended = !plugin && DEFAULT_AGENT_TOOLS.allow.includes(tool.name)
              const allowed = plugin ? pluginAllow : builtinAllow
              const denied = plugin ? pluginDeny : builtinDeny
              const defaultPolicy = !plugin && (blacklist || (defaultAllowList && DEFAULT_AGENT_TOOLS.allow.includes(tool.name))) ? 'allow' : 'deny'
              const isBaselineAllowed = !plugin && !blacklist && defaultAllowList && DEFAULT_AGENT_TOOLS.allow.includes(tool.name)
              const mode = denied.includes(tool.name)
                ? 'deny'
                : allowed.includes(tool.name) && (plugin || !isBaselineAllowed && defaultPolicy !== 'allow')
                  ? 'allow'
                  : 'default'
              const defaultLabel = plugin
                ? 'policy.agentTools.inherit'
                : defaultPolicy === 'allow' ? 'policy.allow' : 'policy.deny'
              return (
                <label className="dshmcp_row" key={tool.source + ':' + tool.name}>
                  <span className="dshmcp_rowMain">
                    <span className="dshmcp_label">{tool.name}{plugin && builtinNames.has(tool.name) ? ' ' + t('group.pluginCatalog.suggestEnable') : ''}</span>
                    <span className="dshmcp_hint">
                      {t(plugin ? 'tool.source.plugin' : 'tool.source.builtin')}{recommended ? ' ⭐' : ''} · {tool.description} · {tool.scopes} {t('group.pluginCatalog.scopes')}
                    </span>
                  </span>
                  <span className="dshmcp_control">
                    <select className="dshmcp_input" value={mode} disabled={disabled} onChange={(event) => onModeChange(tool.name, tool.source, event.target.value as 'default' | 'allow' | 'deny')}>
                      <option value="default">{t('policy.default')} ({t(defaultLabel)})</option>
                      <option value="allow">{t('policy.allow')}</option>
                      <option value="deny">{t('policy.block')}</option>
                    </select>
                  </span>
                </label>
              )
            })}
          </div>
        </div>
      ))}
    </section>
  )
}

/** Visual Skill blacklist: checked entries are always blocked, unchecked entries follow the default policy. */
function SkillBlacklistCatalog({
  t, skills, complete, error, blocked, defaultPolicy, disabled, onToggle,
}: {
  t(key: string): string
  skills: readonly { name: string; description: string; provider?: string; source?: string }[]
  complete: boolean
  error?: string
  blocked: readonly string[]
  defaultPolicy: 'allow' | 'deny'
  disabled: boolean
  onToggle(name: string, blocked: boolean): void
}) {
  return (
    <section className="dshmcp_group">
      <h3 className="dshmcp_groupTitle">{t('group.skillCatalog.title')}</h3>
      <p className="dshmcp_groupDesc">{t('group.skillCatalog.description')}</p>
      {error !== undefined && <p className="dshmcp_note">{t('group.skillCatalog.error')}: {error}</p>}
      {!complete && error === undefined && <p className="dshmcp_note">{t('group.skillCatalog.incomplete')}</p>}
      {complete && skills.length === 0 && <p className="dshmcp_note">{t('group.skillCatalog.empty')}</p>}
      {skills.length > 0 && (
        <div className="dshmcp_rows">
          {skills.map((skill) => (
            <label className="dshmcp_row" key={skill.name}>
              <span className="dshmcp_rowMain">
                <span className="dshmcp_label">{skill.name}</span>
                <span className="dshmcp_hint">
                  {skill.description}
                  {skill.provider === undefined ? '' : ` · ${skill.provider}`}
                  {skill.source === undefined ? '' : ` · ${skill.source}`}
                </span>
              </span>
              <span className="dshmcp_control">
                <span className="dshmcp_hint">{t('group.skillCatalog.block')}</span>
                <input
                  className="dshmcp_check"
                  type="checkbox"
                  checked={blocked.includes(skill.name)}
                  disabled={disabled}
                  aria-label={t('group.skillCatalog.block') + ': ' + skill.name}
                  onChange={(event) => onToggle(skill.name, event.target.checked)}
                />
              </span>
            </label>
          ))}
        </div>
      )}
      <p className="dshmcp_note">
        {t('group.skillCatalog.unchecked')} {t(defaultPolicy === 'allow' ? 'policy.skills.allow' : 'policy.skills.deny')}
      </p>
    </section>
  )
}

export function McpSection({ t, store, tokenFile, heading, backToConversation }: SectionProps) {
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const [activeTab, setActiveTab] = useState<'overview' | 'tools' | 'agentTools' | 'skills' | 'settings'>('overview')
  const [writeError, setWriteError] = useState(false)
  const [status, setStatus] = useState<EndpointStatus>()
  const [statusRead, setStatusRead] = useState(false)
  const [eventsTest, setEventsTest] = useState<EventsTestResult>()
  const [eventsTestSessionId, setEventsTestSessionId] = useState('')
  const [eventsTestMessage, setEventsTestMessage] = useState('请确认你已收到这条来自 DSH MCP Events 的测试消息，并回复当前 Session ID。')
  const [eventsTestBusy, setEventsTestBusy] = useState(false)
  const [eventsTestError, setEventsTestError] = useState<string>()
  const live = useRef(true)

  const value = snapshot.value
  const writable = snapshot.writable && snapshot.status === 'ready' && value !== undefined

  // The status route is polled rather than subscribed: it reports state that
  // changes outside the settings document (a port taken by someone else, a bind
  // that failed), and a slow poll is enough to answer "is it up right now?".
  // A write also refreshes it directly, so the snippet and the token badge
  // reflect a value the user just typed instead of the previous poll's answer.
  const refreshStatus = useCallback(
    () =>
      store.readStatus().then((next) => {
        if (!live.current) return
        // `readStatus` answers `undefined` when the host mounts no status route
        // (or the fetch failed). That is "unknown", not "not listening": the badge
        // must stay hidden rather than assert a state nobody observed.
        setStatusRead(next !== undefined)
        setStatus(next)
      }),
    [store],
  )

  useEffect(() => {
    live.current = true
    void refreshStatus()
    const timer = setInterval(() => {
      void refreshStatus()
    }, 5_000)
    return () => {
      live.current = false
      clearInterval(timer)
    }
  }, [refreshStatus])

  const write = useCallback(
    (path: readonly string[], next: unknown) => {
      setWriteError(false)
      return store.mutate([{ op: 'set', path: [...path], value: next }], snapshot.revision).then(() => refreshStatus()).catch(() => {
        setWriteError(true)
      })
    },
    [store, snapshot.revision, refreshStatus],
  )

  const clear = useCallback(
    (path: readonly string[]) => {
      setWriteError(false)
      return store.mutate([{ op: 'unset', path: [...path] }], snapshot.revision).then(() => refreshStatus()).catch(() => {
        setWriteError(true)
      })
    },
    [store, snapshot.revision, refreshStatus],
  )

  // Whether a token is pinned, as the host itself sees it. The settings mirror
  // can only answer "is the field defined?", which is a proxy that a schema
  // default or an explicitly stored empty string distorts; the status route
  // reports whether the effective credential is a pinned one or the file/generated
  // fallback, which is the actual question. The mirror remains the fallback for a
  // profile whose status route is absent.
  const pinnedFromStatus = status === undefined
    ? undefined
    : status.tokenSource === 'settings' || status.tokenSource === 'config'
  const tokenIsSet = pinnedFromStatus ?? store.secretIsSet('auth.token')

  const publishEventsTest = useCallback(() => {
    const sessionId = eventsTestSessionId.trim()
    const message = eventsTestMessage.trim()
    if (sessionId === '' || message === '') {
      setEventsTestError('请填写 Session ID 和测试内容。')
      return
    }
    setEventsTestBusy(true)
    setEventsTestError(undefined)
    setEventsTest(undefined)
    void store.publishEventsTest(sessionId, message).then(setEventsTest).catch((error: unknown) => {
      setEventsTestError(error instanceof Error ? error.message : String(error))
    }).finally(() => setEventsTestBusy(false))
  }, [store, eventsTestSessionId, eventsTestMessage])

  const pathText = readPath(value, ['http', 'path'])
  // Prefer what the host says it actually bound, then the web-server origin this page
  // knows when the endpoint is mounted-only, then the configuration mirror.
  const url = dialableEndpoint({
    statusUrl: status?.url,
    listening: status?.listening,
    mounted: readPath(value, ['http', 'mountOnWebServer']) === true,
    pageOrigin: typeof window === 'undefined' ? undefined : window.location.origin,
    path: typeof pathText === 'string' ? pathText : undefined,
    configUrl: endpointUrl(
      readPath(value, ['http', 'host']),
      readPath(value, ['http', 'port']),
      pathText,
    ),
  })

  return (
    <div className="dshmcp">
      {heading === true && backToConversation !== undefined && (
        <div className="dshmcp_pageTop">
          <button className="dshmcp_back" type="button" onClick={backToConversation}>
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path d="M10 3.5 5.5 8l4.5 4.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            <span>{t('page.back')}</span>
          </button>
          <h2 className="dshmcp_heading">{t('page.title')}</h2>
        </div>
      )}
      {heading === true && backToConversation === undefined && <h2 className="dshmcp_heading">{t('page.title')}</h2>}
      {snapshot.status === 'loading' && <p className="dshmcp_note">{t('state.loading')}</p>}
      {snapshot.status === 'unavailable' && <p className="dshmcp_error">{t('state.unavailable')}</p>}
      {snapshot.status === 'ready' && !snapshot.writable && <p className="dshmcp_note">{t('state.readonly')}</p>}
      {writeError && <p className="dshmcp_error">{t('state.writeFailed')}</p>}
      {/* The status route answers `undefined` on a host that mounts none. Saying so is
          better than an unexplained missing badge: the panel is honest about what it
          could not observe. */}

      <nav className="dshmcp_tabs" role="tablist" aria-label={t('tabs.label')}>
        {(['overview', 'tools', 'agentTools', 'skills', 'settings'] as const).map((tab) => (
          <button
            key={tab}
            className={'dshmcp_tab' + (activeTab === tab ? ' dshmcp_tabActive' : '')}
            type="button"
            role="tab"
            id={`dshmcp-tab-${tab}`}
            aria-controls={`dshmcp-panel-${tab}`}
            aria-selected={activeTab === tab}
            tabIndex={activeTab === tab ? 0 : -1}
            onClick={() => setActiveTab(tab)}
          >
            {t('tabs.' + tab)}
            {tab === 'tools' && <span className="dshmcp_tabCount">{GROUPS.find((group) => group.id === 'tools')?.fields.length ?? 0}</span>}
            {tab === 'agentTools' && <span className="dshmcp_tabCount">{status?.agentToolCatalog?.tools?.length ?? 0}</span>}
            {tab === 'skills' && <span className="dshmcp_tabCount">{status?.skillCatalog?.skills?.length ?? 0}</span>}
          </button>
        ))}
      </nav>

      <div className="dshmcp_tabPanel" role="tabpanel" id={`dshmcp-panel-${activeTab}`} aria-labelledby={`dshmcp-tab-${activeTab}`} key={activeTab}>
      {activeTab === 'overview' && (
        <>
          <ReadmeContent />
          <section className="dshmcp_group" aria-labelledby="dshmcp-events-test-title">
            <h3 className="dshmcp_groupTitle" id="dshmcp-events-test-title">{t('diagnostics.title')}</h3>
            <p className="dshmcp_groupDesc">{t('diagnostics.description')}</p>
            <label className="dshmcp_label" htmlFor="dshmcp-events-test-session">{t('diagnostics.sessionId')}</label>
            <input id="dshmcp-events-test-session" className="dshmcp_input" type="text" value={eventsTestSessionId} onChange={(event) => setEventsTestSessionId(event.currentTarget.value)} placeholder="session-..." autoComplete="off" spellCheck={false} />
            <label className="dshmcp_label" htmlFor="dshmcp-events-test-message">{t('diagnostics.message')}</label>
            <textarea id="dshmcp-events-test-message" className="dshmcp_textarea" value={eventsTestMessage} onChange={(event) => setEventsTestMessage(event.currentTarget.value)} rows={4} />
            <button className="dshmcp_btn" type="button" disabled={eventsTestBusy || eventsTestSessionId.trim() === '' || eventsTestMessage.trim() === ''} onClick={publishEventsTest}>
              {eventsTestBusy ? t('diagnostics.running') : t('diagnostics.run')}
            </button>
            {eventsTestError !== undefined && <p className="dshmcp_error">{eventsTestError}</p>}
            {eventsTest !== undefined && (
              <div className="dshmcp_diagnostics" aria-live="polite">
                <p className="dshmcp_note"><strong>{t('diagnostics.published')}</strong></p>
                <p>{t('diagnostics.testId')}: <code>{eventsTest.testId}</code></p>
                <p>{t('diagnostics.sessionId')}: <code>{eventsTest.sessionId}</code></p>
                <p>{t('diagnostics.resourceUri')}: <code>{eventsTest.resourceUri}</code></p>
                <p>{t('diagnostics.messageId')}: <code>{eventsTest.messageId}</code></p>
                <p>{t('diagnostics.notification')}: <code>{eventsTest.notification}</code></p>
                <p className="dshmcp_note">{t('diagnostics.notificationSent')}</p>
                <p>{t('diagnostics.expectedReply')}: <code>{eventsTest.message}</code></p>
                <p className="dshmcp_note">{t('diagnostics.timestamp')}: {new Date(eventsTest.publishedAt).toLocaleString()}</p>
              </div>
            )}
          </section>
        </>
      )}

      {activeTab === 'agentTools' && (
        <section className="dshmcp_group dshmcp_agentToolsMaster">
          <h3 className="dshmcp_groupTitle">{t('group.agentTools.masterTitle')}</h3>
          <p className="dshmcp_groupDesc">{t('group.agentTools.masterDescription')}</p>
          <div className="dshmcp_rows">
            <FieldRow
              t={t}
              field={AGENT_TOOLS_MASTER_FIELD}
              value={readPath(value, AGENT_TOOLS_MASTER_FIELD.path)}
              disabled={!writable}
              onWrite={(next) => { void write(AGENT_TOOLS_MASTER_FIELD.path, next) }}
            />
          </div>
        </section>
      )}

      {GROUPS.filter((group) => activeTab === 'tools' ? group.id === 'tools' : activeTab === 'agentTools' ? group.id === 'agentTools' : activeTab === 'skills' ? group.id === 'skills' : activeTab === 'settings' ? ['endpoint', 'oauth', 'session', 'limits', 'approval'].includes(group.id) : false).map((group) => (
        <div key={group.id}>
          <Group
            t={t}
            group={group}
            value={value}
            disabled={!writable}
            onWrite={(field, next) => {
              void write(field.path, next)
            }}
            onBulkWrite={(enabled) => {
              setWriteError(false)
              void store.mutate(group.fields.map((field) => ({ op: 'set' as const, path: [...field.path], value: enabled })), snapshot.revision).catch(() => setWriteError(true))
            }}
          />
          {group.id === 'oauth' && (
            <div className="dshmcp_rows">
              <TokenRow
                t={t}
                field="oauth.adminPassword"
                isSet={status?.oauthAdminPasswordSource !== undefined ? true : store.secretIsSet('oauth.adminPassword')}
                copyValue={status?.oauthAdminPassword}
                disabled={!writable}
                onWrite={(next) => { void write(OAUTH_ADMIN_PASSWORD_FIELD.path, next) }}
                onClear={() => { void clear(OAUTH_ADMIN_PASSWORD_FIELD.path) }}
              />
            </div>
          )}
          {group.id === 'skills' && (
            <SkillBlacklistCatalog
              t={t}
              skills={status?.skillCatalog?.skills ?? []}
              complete={status?.skillCatalog?.complete ?? false}
              error={status?.skillCatalog?.error}
              blocked={Array.isArray(readPath(value, ['skills', 'deny'])) ? readPath(value, ['skills', 'deny']) as string[] : []}
              defaultPolicy={readPath(value, ['skills', 'default']) === 'deny' ? 'deny' : 'allow'}
              disabled={!writable}
              onToggle={(name, blocked) => {
                const current = readPath(value, ['skills', 'deny'])
                const denied = Array.isArray(current) ? [...current as string[]] : []
                const next = denied.filter((entry) => entry !== name)
                if (blocked) next.push(name)
                setWriteError(false)
                void store.mutate([{ op: 'set', path: ['skills', 'deny'], value: next }], snapshot.revision).catch(() => setWriteError(true))
              }}
            />
          )}
          {group.id === 'agentTools' && (
            <AgentToolCatalog
              t={t}
              tools={status?.agentToolCatalog?.tools ?? []}
              agentsScanned={status?.agentToolCatalog?.agentsScanned ?? 0}
              includePluginTools={readPath(value, ['agentTools', 'includePluginTools']) === true}
              blacklist={readPath(value, ['agentTools', 'policy', 'blacklist']) === true}
              builtinAllow={Array.isArray(readPath(value, ['agentTools', 'allow'])) ? readPath(value, ['agentTools', 'allow']) as string[] : [...DEFAULT_AGENT_TOOLS.allow]}
              builtinDeny={Array.isArray(readPath(value, ['agentTools', 'deny'])) ? readPath(value, ['agentTools', 'deny']) as string[] : []}
              pluginAllow={Array.isArray(readPath(value, ['agentTools', 'pluginAllow'])) ? readPath(value, ['agentTools', 'pluginAllow']) as string[] : []}
              pluginDeny={Array.isArray(readPath(value, ['agentTools', 'pluginDeny'])) ? readPath(value, ['agentTools', 'pluginDeny']) as string[] : []}
              disabled={!writable}
              onBulkMode={(mode) => {
                const visibleTools = groupAgentTools(status?.agentToolCatalog?.tools ?? [])
                  .filter((group) => group.source === 'builtin' || readPath(value, ['agentTools', 'includePluginTools']) === true)
                  .flatMap((group) => group.tools)
                const builtinNames = new Set(visibleTools.filter((tool) => tool.source === 'builtin').map((tool) => tool.name))
                const pluginNames = new Set(visibleTools.filter((tool) => tool.source === 'plugin').map((tool) => tool.name))
                const recommendedNames = new Set(visibleTools
                  .filter((tool) => tool.source === 'builtin' && DEFAULT_AGENT_TOOLS.allow.includes(tool.name))
                  .map((tool) => tool.name))
                const currentBuiltinAllow = readPath(value, ['agentTools', 'allow'])
                const currentBuiltinDeny = readPath(value, ['agentTools', 'deny'])
                const currentPluginAllow = readPath(value, ['agentTools', 'pluginAllow'])
                const currentPluginDeny = readPath(value, ['agentTools', 'pluginDeny'])
                const builtinAllowed = Array.isArray(currentBuiltinAllow) ? currentBuiltinAllow as string[] : [...DEFAULT_AGENT_TOOLS.allow]
                const builtinDenied = Array.isArray(currentBuiltinDeny) ? currentBuiltinDeny as string[] : []
                const pluginAllowed = Array.isArray(currentPluginAllow) ? currentPluginAllow as string[] : []
                const pluginDenied = Array.isArray(currentPluginDeny) ? currentPluginDeny as string[] : []
                const targetBuiltinNames = mode === 'recommended' ? recommendedNames : builtinNames
                const targetPluginNames = mode === 'recommended' ? new Set<string>() : pluginNames
                const nextBuiltinAllow = mode === 'deny'
                  ? builtinAllowed.filter((name) => !targetBuiltinNames.has(name))
                  : [...new Set([...builtinAllowed, ...targetBuiltinNames])]
                const nextBuiltinDeny = mode === 'deny'
                  ? [...new Set([...builtinDenied, ...targetBuiltinNames])]
                  : builtinDenied.filter((name) => !targetBuiltinNames.has(name))
                const nextPluginAllow = mode === 'recommended' ? pluginAllowed : mode === 'deny'
                  ? pluginAllowed.filter((name) => !targetPluginNames.has(name))
                  : [...new Set([...pluginAllowed, ...targetPluginNames])]
                const nextPluginDeny = mode === 'recommended' ? pluginDenied : mode === 'deny'
                  ? [...new Set([...pluginDenied, ...targetPluginNames])]
                  : pluginDenied.filter((name) => !targetPluginNames.has(name))
                setWriteError(false)
                void store.mutate([
                  { op: 'set', path: ['agentTools', 'allow'], value: nextBuiltinAllow },
                  { op: 'set', path: ['agentTools', 'deny'], value: nextBuiltinDeny },
                  { op: 'set', path: ['agentTools', 'pluginAllow'], value: nextPluginAllow },
                  { op: 'set', path: ['agentTools', 'pluginDeny'], value: nextPluginDeny },
                ], snapshot.revision).catch(() => setWriteError(true))
              }}
              onGroupBulkMode={(names, source, mode) => {
                const plugin = source === 'plugin'
                const allowPath = plugin ? ['agentTools', 'pluginAllow'] : ['agentTools', 'allow']
                const denyPath = plugin ? ['agentTools', 'pluginDeny'] : ['agentTools', 'deny']
                const currentAllow = readPath(value, allowPath)
                const currentDeny = readPath(value, denyPath)
                const allowed = Array.isArray(currentAllow) ? currentAllow as string[] : (plugin ? [] : [...DEFAULT_AGENT_TOOLS.allow])
                const denied = Array.isArray(currentDeny) ? currentDeny as string[] : []
                const targets = new Set(names)
                const nextAllowed = mode === 'allow'
                  ? [...new Set([...allowed, ...names])]
                  : allowed.filter((name) => !targets.has(name))
                const nextDenied = mode === 'deny'
                  ? [...new Set([...denied, ...names])]
                  : denied.filter((name) => !targets.has(name))
                setWriteError(false)
                void store.mutate([
                  { op: 'set', path: allowPath, value: nextAllowed },
                  { op: 'set', path: denyPath, value: nextDenied },
                ], snapshot.revision).catch(() => setWriteError(true))
              }}
              onModeChange={(name, source, mode) => {
                const plugin = source === 'plugin'
                const allowPath = plugin ? ['agentTools', 'pluginAllow'] : ['agentTools', 'allow']
                const denyPath = plugin ? ['agentTools', 'pluginDeny'] : ['agentTools', 'deny']
                const currentAllow = readPath(value, allowPath)
                const currentDeny = readPath(value, denyPath)
                const allowed = Array.isArray(currentAllow) ? [...currentAllow as string[]] : (plugin ? [] : [...DEFAULT_AGENT_TOOLS.allow])
                const denied = Array.isArray(currentDeny) ? [...currentDeny as string[]] : []
                const nextAllowed = allowed.filter((entry) => entry !== name)
                const nextDenied = denied.filter((entry) => entry !== name)
                if (mode === 'allow') nextAllowed.push(name)
                if (mode === 'deny') nextDenied.push(name)
                if (mode === 'default' && !plugin && readPath(value, ['agentTools', 'policy', 'blacklist']) !== true && DEFAULT_AGENT_TOOLS.allow.includes(name)) nextAllowed.push(name)
                setWriteError(false)
                void store.mutate([
                  { op: 'set', path: allowPath, value: nextAllowed },
                  { op: 'set', path: denyPath, value: nextDenied },
                ], snapshot.revision).catch(() => setWriteError(true))
              }}
            />
          )}
        </div>
      ))}

      {activeTab === 'settings' && <>
      {!statusRead && <p className="dshmcp_note">{t('state.statusUnknown')}</p>}
      <section className="dshmcp_group">
        <h3 className="dshmcp_groupTitle">{t('group.auth.title')}</h3>
        <p className="dshmcp_groupDesc">{t('group.auth.description')}</p>
        <div className="dshmcp_rows">
          <TokenRow
            t={t}
            field="auth.token"
            isSet={tokenIsSet}
            disabled={!writable}
            onWrite={(next) => {
              void write(['auth', 'token'], next).then(() => refreshStatus())
            }}
            onClear={() => {
              void clear(['auth', 'token']).then(() => refreshStatus())
            }}
          />
        </div>
      </section>

      {url !== undefined && (
        <ClientConfig
          t={t}
          url={url}
        mounted={readPath(value, ['http', 'mountOnWebServer']) === true}
        token={status?.token}
        tokenSource={status?.tokenSource}
        tokenFile={status?.tokenFile ?? tokenFile}
          status={status}
          statusRead={statusRead}
        />
      )}

      {url !== undefined && <StdioChannelConfig t={t} url={url} token={status?.token} />}
      </>}
      </div>
    </div>
  )
}
