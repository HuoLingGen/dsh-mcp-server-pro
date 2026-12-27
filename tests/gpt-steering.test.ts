import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'

import { installGptSteering } from '../src/mcp/gpt-steering.js'
import type { GptEvents } from '../src/mcp/events.js'

interface TestMessage {
  readonly id: string
  readonly content: readonly { readonly type: string; readonly text?: string }[]
  readonly source: { readonly kind: string; readonly rpcId?: string }
}

function makeMessage(id: string, text: string, rpcId?: string): TestMessage {
  return {
    id,
    content: [{ type: 'text', text }],
    source: { kind: 'user', ...(rpcId === undefined ? {} : { rpcId }) },
  }
}

function setup() {
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const options = new Map<string, unknown>()
  const context = {
    on: (event: string, handler: (...args: never[]) => unknown, handlerOptions?: unknown) => {
      handlers.set(event, handler as (...args: unknown[]) => unknown)
      options.set(event, handlerOptions)
      return () => { handlers.delete(event) }
    },
  }
  const publishMessage = vi.fn(async (_text: string, _source?: string, _sourceMessageId?: string) => ({ id: 'gpt-msg-1', recipients: 1 }))
  const onError = vi.fn()
  const onQueued = vi.fn()
  const dispose = installGptSteering(context, { publishMessage } as unknown as GptEvents, { onError, onQueued })
  return { handlers, options, publishMessage, onError, onQueued, dispose }
}

describe('DSH to-gpt steering', () => {
  it('receives Agent events from contexts outside the plugin filter', async () => {
    const root = new Context()
    const agentContext = root.extend({ [Context.filter]: () => false })
    const publishMessage = vi.fn(async () => ({ id: 'gpt-msg-global', recipients: 1 }))
    const fiber = await root.plugin({
      name: 'gpt-steering-global-filter-test',
      apply(ctx) {
        installGptSteering(ctx, { publishMessage } as unknown as GptEvents)
      },
    })

    try {
      const emit = root.events.emit.bind(root.events) as (...args: unknown[]) => void
      emit(agentContext, 'agent/inbox/inserted', {
        agent: { session: { id: 'session-global' } },
        message: makeMessage('ui-global', 'to-gpt cross-session delivery'),
      })
      await vi.waitFor(() => expect(publishMessage).toHaveBeenCalledWith(
        'cross-session delivery', 'dsh-ui', 'session-global:ui-global', 'session-global',
      ))
    } finally {
      await fiber.dispose()
    }
  })

  it('publishes from inbox/inserted immediately and ignores MCP-originated messages', async () => {
    const state = setup()
    try {
      const inserted = state.handlers.get('agent/inbox/inserted')!
      const remove = vi.fn(() => true)
      inserted({
        agent: { session: { id: 'session-1' }, inbox: { remove } },
        message: makeMessage('ui-1', 'to-gpt Please review the running task.'),
      } as never)
      await vi.waitFor(() => expect(state.publishMessage).toHaveBeenCalledOnce())
      await vi.waitFor(() => expect(remove).toHaveBeenCalledOnce())
      expect(remove).toHaveBeenCalledOnce()
      expect(remove).toHaveBeenCalledWith('ui-1')
      expect(state.publishMessage).toHaveBeenCalledWith(
        'Please review the running task.', 'dsh-ui', 'session-1:ui-1', 'session-1',
      )

      inserted({
        agent: { session: { id: 'session-1' }, inbox: { remove } },
        message: makeMessage('mcp-1', 'to-gpt this is an MCP prompt', 'rpc-123'),
      } as never)
      await Promise.resolve()
      expect(state.publishMessage).toHaveBeenCalledOnce()
      expect(remove).toHaveBeenCalledOnce()
    } finally {
      state.dispose()
    }
  })

  it('shares the in-flight publication when the Agent claims the message before persistence completes', async () => {
    const state = setup()
    try {
      let resolvePublication!: (result: { id: string; recipients: number }) => void
      state.publishMessage.mockImplementation(() => new Promise((resolve) => {
        resolvePublication = resolve
      }))

      const routed = makeMessage('ui-race', 'to-gpt inspect the active task')
      const ordinary = makeMessage('ui-ordinary', 'continue local work')
      const remove = vi.fn(() => true)
      const inserted = state.handlers.get('agent/inbox/inserted')!
      inserted({
        agent: { session: { id: 'session-race' }, inbox: { remove } },
        message: routed,
      } as never)

      const preStep = state.handlers.get('agent/pre-step')!
      const payload = {
        agent: { session: { id: 'session-race' }, inbox: { remove } },
        messages: [routed, ordinary],
      }
      let nextCalled = false
      const decisionPromise = preStep(payload as never, async () => {
        nextCalled = true
        return { kind: 'enter', messages: payload.messages, startsRequestSeries: true }
      })

      // The claimed batch is filtered before downstream middleware runs,
      // while pre-step waits for the exact publication started by inserted.
      expect(payload.messages).toEqual([ordinary])
      expect(nextCalled).toBe(false)
      expect(state.publishMessage).toHaveBeenCalledOnce()

      resolvePublication({ id: 'gpt-msg-race', recipients: 1 })
      const decision = await decisionPromise as { kind: string; messages?: TestMessage[] }
      expect(decision.kind).toBe('enter')
      expect(decision.messages).toEqual([ordinary])
      expect(nextCalled).toBe(true)
      await vi.waitFor(() => expect(remove).toHaveBeenCalledWith('ui-race'))
      expect(state.publishMessage).toHaveBeenCalledOnce()
    } finally {
      state.dispose()
    }
  })

  it('removes to-gpt messages before the local model step but preserves ordinary and MCP messages', async () => {
    const state = setup()
    try {
      const preStep = state.handlers.get('agent/pre-step')!
      const routed = makeMessage('ui-1', 'to-gpt pause the task and inspect the result')
      const ordinary = makeMessage('ui-2', 'continue the local task')
      const mcp = makeMessage('mcp-1', 'to-gpt do not route this', 'rpc-456')
      const payload = {
        agent: { session: { id: 'session-1' } },
        messages: [routed, ordinary, mcp],
      }
      let messagesSeenByNext: TestMessage[] = []
      const decision = await preStep(payload as never, async () => {
        messagesSeenByNext = [...payload.messages]
        return { kind: 'enter', messages: payload.messages, startsRequestSeries: true }
      }) as {
        kind: string
        messages?: TestMessage[]
      }

      expect(decision.kind).toBe('enter')
      expect(decision.messages).toEqual([ordinary, mcp])
      expect(messagesSeenByNext).toEqual([ordinary, mcp])
      expect(state.publishMessage).toHaveBeenCalledOnce()
      expect(state.publishMessage).toHaveBeenCalledWith(
        'pause the task and inspect the result', 'dsh-ui', 'session-1:ui-1', 'session-1',
      )
      expect(state.options.get('agent/inbox/inserted')).toEqual({ global: true })
      expect(state.options.get('agent/pre-step')).toEqual({ prepend: true, global: true })
    } finally {
      state.dispose()
    }
  })

  it('rejects the local step when the batch contains only to-gpt messages', async () => {
    const state = setup()
    try {
      const preStep = state.handlers.get('agent/pre-step')!
      const routed = makeMessage('ui-1', 'to-gpt send this to ChatGPT')
      const decision = await preStep({
        agent: { session: { id: 'session-1' } },
        messages: [routed],
      }, async () => ({ kind: 'enter', messages: [routed] })) as { kind: string }
      expect(decision).toEqual({ kind: 'reject' })
      expect(state.publishMessage).toHaveBeenCalledWith('send this to ChatGPT', 'dsh-ui', 'session-1:ui-1', 'session-1')
    } finally {
      state.dispose()
    }
  })

  it('preserves attachment limitations explicitly in the forwarded message', async () => {
    const state = setup()
    try {
      const inserted = state.handlers.get('agent/inbox/inserted')!
      inserted({
        agent: { session: { id: 'session-1' } },
        message: {
          id: 'ui-image',
          source: { kind: 'user' },
          content: [{ type: 'text', text: 'to-gpt inspect this image' }, { type: 'image', data: 'not-forwarded' }],
        },
      } as never)
      await vi.waitFor(() => expect(state.publishMessage).toHaveBeenCalledOnce())
      expect(state.publishMessage).toHaveBeenCalledWith(
        'inspect this image\n\n[DSH note: this input also contained non-text attachments; this version forwards text only.]',
        'dsh-ui',
        'session-1:ui-image', 'session-1',
      )
    } finally {
      state.dispose()
    }
  })

  it('requeues a message after a durable inbox write fails and never falls through to the local model', async () => {
    const state = setup()
    try {
      state.publishMessage.mockRejectedValueOnce(new Error('temporary store failure'))
      const inserted = state.handlers.get('agent/inbox/inserted')!
      const routed = makeMessage('ui-retry', 'to-gpt retry this delivery')
      const remove = vi.fn(() => true)
      const splice = vi.fn((messages: readonly TestMessage[]) => {
        inserted({ agent: { session: { id: 'session-1' }, inbox: { remove, splice: splice as never } }, message: messages[0] } as never)
      })
      const preStep = state.handlers.get('agent/pre-step')!
      const decision = await preStep({
        agent: { session: { id: 'session-1' }, inbox: { remove, splice: splice as never } },
        messages: [routed],
      }, async () => ({ kind: 'enter', messages: [routed] })) as { kind: string }

      expect(decision).toEqual({ kind: 'reject' })
      expect(splice).toHaveBeenCalledWith([routed], { target: 'nextStep', wakeup: false })
      await vi.waitFor(() => expect(state.publishMessage).toHaveBeenCalledTimes(2))
      await vi.waitFor(() => expect(remove).toHaveBeenCalledOnce())
    } finally {
      state.dispose()
    }
  })
})
