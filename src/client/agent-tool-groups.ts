import { agentToolNameIdentity, type AgentToolCatalogEntry, type AgentToolCatalogGroupBy, type AgentToolCatalogSource } from '../status.js'

export interface NormalizedAgentToolCatalogEntry extends AgentToolCatalogEntry {
  readonly source: AgentToolCatalogSource
  readonly groupBy: AgentToolCatalogGroupBy
  readonly groupKey: string
  readonly groupLabel: string
}

export interface AgentToolCatalogGroup {
  readonly key: string
  readonly source: AgentToolCatalogSource
  readonly groupBy: AgentToolCatalogGroupBy
  readonly label: string
  readonly tools: readonly NormalizedAgentToolCatalogEntry[]
}

function safeGroupText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' || trimmed === 'undefined' || trimmed === 'null' ? undefined : trimmed
}

/** Normalize old or incomplete status payloads before filtering, binding or rendering. */
export function groupAgentTools(tools: readonly AgentToolCatalogEntry[]): AgentToolCatalogGroup[] {
  const groups = new Map<string, {
    key: string
    source: AgentToolCatalogSource
    groupBy: AgentToolCatalogGroupBy
    label: string
    tools: NormalizedAgentToolCatalogEntry[]
  }>()

  for (const tool of tools) {
    const fallback = agentToolNameIdentity(tool.name, tool.source)
    const explicitKind = tool.groupBy
    const explicitLabel = safeGroupText(tool.groupLabel)
    let identity = fallback

    // Only metadata-backed dimensions outrank the name. Generic/old values such
    // as plugin, builtin or unassigned must never suppress a useful __ prefix.
    if ((explicitKind === 'provider' || explicitKind === 'directory' || explicitKind === 'namespace') && explicitLabel !== undefined) {
      const explicitKey = safeGroupText(tool.groupKey)
      identity = {
        source: fallback.source,
        groupBy: explicitKind,
        groupKey: explicitKey ?? fallback.source + ':' + explicitKind + ':' + explicitLabel,
        groupLabel: explicitLabel,
      }
    } else if (explicitKind === 'prefix' && explicitLabel !== undefined && fallback.groupBy !== 'prefix') {
      const explicitKey = safeGroupText(tool.groupKey)
      identity = {
        source: fallback.source,
        groupBy: 'prefix',
        groupKey: explicitKey ?? fallback.source + ':prefix:' + explicitLabel,
        groupLabel: explicitLabel,
      }
    }

    const normalizedTool: NormalizedAgentToolCatalogEntry = {
      ...tool,
      source: identity.source,
      groupBy: identity.groupBy,
      groupKey: identity.groupKey,
      groupLabel: identity.groupLabel,
    }
    let group = groups.get(identity.groupKey)
    if (group === undefined) {
      group = { key: identity.groupKey, source: identity.source, groupBy: identity.groupBy, label: identity.groupLabel, tools: [] }
      groups.set(identity.groupKey, group)
    }
    group.tools.push(normalizedTool)
  }

  const order: Record<AgentToolCatalogGroupBy, number> = {
    builtin: 0,
    provider: 1,
    directory: 2,
    namespace: 3,
    prefix: 4,
    plugin: 5,
    unassigned: 6,
  }
  return [...groups.values()].sort((left, right) => {
    const sourceOrder = (left.source === 'builtin' ? 0 : 1) - (right.source === 'builtin' ? 0 : 1)
    return sourceOrder || order[left.groupBy] - order[right.groupBy] || left.label.localeCompare(right.label)
  })
}
