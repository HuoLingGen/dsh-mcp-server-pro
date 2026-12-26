import type { GptEvents } from './events.js'

interface DshUserMessage {
  readonly id: string
  readonly content: unknown
  readonly source?: { readonly kind?: string; readonly rpcId?: unknown }
}

interface DshAgent {
  readonly session?: { readonly id?: string }
  readonly inbox?: {
    remove(messageId: string): boolean
    splice(messages: readonly DshUserMessage[], options: { readonly target: 'nextStep'; readonly wakeup: false }): unknown
  }
}

interface InboxInsertedPayload {
  readonly agent: DshAgent
  readonly message: DshUserMessage
}

interface PreStepPayload {
  readonly agent: DshAgent
  messages: DshUserMessage[]
}

type PreStepDecision =
  | { readonly kind: 'reject'; readonly [key: string]: unknown }
  | { readonly kind: 'enter'; readonly messages: readonly DshUserMessage[]; readonly [key: string]: unknown }

interface DshAgentEventContext {
  on(
    event: 'agent/inbox/inserted',
    handler: (payload: InboxInsertedPayload) => void,
    options?: { readonly global?: boolean },
  ): () => void
  on(
    event: 'agent/pre-step',
    handler: (payload: PreStepPayload, next: () => Promise<PreStepDecision>) => Promise<PreStepDecision>,
    options?: { readonly prepend?: boolean; readonly global?: boolean },
  ): () => void
}

interface ParsedSteeringMessage {
  readonly text: string
  readonly hasAttachments: boolean
}

const MAX_ROUTED_MESSAGES = 2_000

function parseSteeringMessage(message: DshUserMessage): ParsedSteeringMessage | undefined {
  if (message.source?.kind !== 'user' || message.source.rpcId !== undefined) return undefined

  const blocks = Array.isArray(message.content) ? message.content : []
  const text = typeof message.content === 'string'
    ? message.content
    : blocks
      .filter((block): block is { type: 'text'; text: string } =>
        typeof block === 'object' && block !== null
        && (block as { type?: unknown }).type === 'text'
        && typeof (block as { text?: unknown }).text === 'string')
      .map((block) => block.text)
      .join('')

  if (!text.startsWith('to-gpt ')) return undefined

  const body = text.slice('to-gpt '.length).trim()
  const hasAttachments = blocks.some((block) =>
    typeof block === 'object' && block !== null && (block as { type?: unknown }).type !== 'text')
  return {
    text: hasAttachments
      ? `${body}\n\n[DSH note: this input also contained non-text attachments; this version forwards text only.]`
      : body,
    hasAttachments,
  }
}

function sourceMessageId(agent: DshAgent, message: DshUserMessage): string {
  const sessionId = agent.session?.id
  return `${typeof sessionId === 'string' && sessionId !== '' ? sessionId : 'session'}:${message.id}`
}

/**
 * Routes DSH UI `to-gpt ` messages without giving them to the local model.
 *
 * inbox/inserted publishes immediately (including while the Agent is busy).
 * pre-step removes the same message from the claimed batch before the Agent
 * commits user/message history or starts an LLM step. MCP-originated messages
 * carry source.rpcId and are deliberately left on the existing session_prompt
 * path.
 */
export function installGptSteering(
  context: unknown,
  events: GptEvents,
  options: {
    readonly onError?: (message: string, error: unknown) => void
    readonly onQueued?: (messageId: string) => void
  } = {},
): () => void {
  const agentContext = context as DshAgentEventContext
  const onError = options.onError ?? (() => {})
  const onQueued = options.onQueued ?? (() => {})
  const pending = new Map<string, Promise<{ id: string; recipients: number }>>()

  const ensurePublished = (agent: DshAgent, message: DshUserMessage): Promise<{ id: string; recipients: number }> | undefined => {
    const parsed = parseSteeringMessage(message)
    if (parsed === undefined) return undefined
    const key = sourceMessageId(agent, message)
    const existing = pending.get(key)
    if (existing !== undefined) return existing

    if (pending.size >= MAX_ROUTED_MESSAGES) {
      const oldest = pending.keys().next().value
      if (oldest !== undefined) pending.delete(oldest)
    }

    const publication = events.publishMessage(parsed.text, 'dsh-ui', key, agent.session?.id)
    pending.set(key, publication)
    void publication.then((result) => {
      if (result.recipients === 0) onQueued(message.id)
    }, (error: unknown) => {
      onError(`Could not publish DSH message ${message.id} to the GPT inbox`, error)
      if (pending.get(key) === publication) pending.delete(key)
    })
    return publication
  }

  const stopInserted = agentContext.on('agent/inbox/inserted', ({ agent, message }) => {
    // This notification is fire-and-forget by design. Start the webhook path
    // immediately. Remove it from the local Agent inbox only after the GPT
    // inbox write is durable; if the Agent already claimed it, pre-step below
    // filters it before model execution.
    const publication = ensurePublished(agent, message)
    if (publication === undefined) return
    void publication.then(() => {
      try {
        agent.inbox?.remove(message.id)
      } catch (error) {
        onError(`Could not remove routed DSH message ${message.id} from the local Agent inbox`, error)
      }
    }, () => {
      // Keep the original message in the DSH inbox. The pre-step hook retries
      // publication and will never hand a failed to-gpt message to the model.
    })
  }, { global: true })

  const stopPreStep = agentContext.on('agent/pre-step', async (payload, next) => {
    const routed = payload.messages
      .map((message) => ({ message, key: sourceMessageId(payload.agent, message), publication: ensurePublished(payload.agent, message) }))
      .filter((entry): entry is { message: DshUserMessage; key: string; publication: Promise<{ id: string; recipients: number }> } =>
        entry.publication !== undefined)

    if (routed.length === 0) return await next()

    // Remove steering messages from the waterfall payload before invoking
    // downstream pre-step handlers. Filtering only the final decision would
    // still expose these messages to other local Agent middleware.
    const routedKeys = new Set(routed.map((entry) => entry.key))
    payload.messages = payload.messages.filter((message) => !routedKeys.has(sourceMessageId(payload.agent, message)))

    const results = await Promise.allSettled(routed.map((entry) => entry.publication))
    for (const entry of routed) pending.delete(entry.key)
    for (let index = 0; index < routed.length; index += 1) {
      if (results[index]?.status !== 'rejected') continue
      try { payload.agent.inbox?.splice([routed[index]!.message], { target: 'nextStep', wakeup: false }) } catch (error) {
        onError(`Could not requeue DSH message ${routed[index]!.message.id} after GPT inbox failure`, error)
      }
    }

    if (payload.messages.length === 0) return { kind: 'reject' }

    const decision = await next()
    if (decision.kind === 'reject') return decision
    const remaining = decision.messages.filter((message) => !routedKeys.has(sourceMessageId(payload.agent, message)))
    if (remaining.length === 0) return { kind: 'reject' }
    return remaining.length === decision.messages.length ? decision : { ...decision, messages: remaining }
  }, { prepend: true, global: true })

  return () => {
    stopPreStep()
    stopInserted()
    pending.clear()
  }
}
