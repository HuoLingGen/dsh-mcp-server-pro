import { describe, expect, it, vi } from 'vitest'

import { installTrace } from '../src/mcp/trace.js'
import type { Config } from '../src/config.js'

interface StoredEvent {
  readonly type: string
  readonly data: Record<string, unknown>
  readonly seq: number
}

let traceHarnessIndex = 0

function traceHarness(seedEvents: StoredEvent[] = []) {
  traceHarnessIndex += 1
  const sessionId = `session-trace-test-${traceHarnessIndex}`
  const events: StoredEvent[] = [...seedEvents]
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const registered: unknown[] = []
  const sessions = { flush: vi.fn(async () => true) }
  const session = {
    id: sessionId,
    append(records: readonly (readonly unknown[])[]) {
      const committed = records.map((record) => {
        const [type, data] = record
        const event = {
          type: String(type),
          data: data as Record<string, unknown>,
          seq: events.length + 1,
        }
        events.push(event)
        return event
      })
      return committed
    },
  }
  const agent = {
    id: session.id,
    session,
    status: 'idle',
    async runMaintenance<T>(job: (signal: AbortSignal) => Promise<T>): Promise<T> {
      return job(new AbortController().signal)
    },
  }
  const ctx = {
    tools: {
      register(tool: unknown) {
        registered.push(tool)
        return () => {
          const index = registered.indexOf(tool)
          if (index >= 0) registered.splice(index, 1)
        }
      },
    },
    sessionQuery: {
      async readSession(sessionId: string) {
        expect(sessionId).toBe(session.id)
        // Match the immutable snapshot returned by DSH. Two independent
        // module copies must not observe each other's later appends in-place.
        return { events: [...events] }
      },
    },
    get(name: string) {
      return name === 'sessions' ? sessions : undefined
    },
    on(name: string, handler: (...args: unknown[]) => unknown) {
      handlers.set(name, handler)
      return () => handlers.delete(name)
    },
    logger: { warn: vi.fn(), debug: vi.fn() },
  }
  const config = { tools: { trace: true } } as unknown as Config
  const dispose = installTrace(ctx as unknown as Parameters<typeof installTrace>[0], () => config)
  return { agent, config, ctx, dispose, events, handlers, registered, sessions }
}

describe('DSH 0.3 direct tool-call trace compatibility', () => {
  it('records an external tool call when the batch executor has no model-step log', async () => {
    const harness = traceHarness()
    const hook = harness.handlers.get('tools/execute') as (
      exec: unknown,
      next: () => Promise<unknown>,
    ) => Promise<unknown>
    const exec = {
      callId: 'external-call-1',
      name: 'read',
      arguments: { file_path: 'README.md' },
      agent: harness.agent,
      signal: new AbortController().signal,
    }
    const result = {
      isError: false,
      value: { text: 'hello' },
      content: [{ type: 'text', text: 'hello' }],
    }

    const returned = await hook(exec, async () => result)

    expect(returned).toBe(result)
    expect(harness.events.map((event) => event.type)).toEqual([
      'turn/start',
      'step/start',
      'assistant/message',
      'tool/call',
      'tool/result',
    ])
    expect(harness.events[2]?.data.message).toMatchObject({
      source: { kind: 'model', provider: 'mcp-external', model: 'MCP-外部调用' },
      content: [
        { type: 'tool-call', id: 'external-call-1', name: 'read' },
      ],
    })
    expect(harness.events[2]?.data.stream).toEqual([])
    expect(harness.events[3]?.data).toMatchObject({
      callId: 'external-call-1',
      name: 'read',
      arguments: JSON.stringify({ file_path: 'README.md' }),
    })
    expect(harness.events[4]?.data.message).toMatchObject({
      role: 'tool',
      toolCallId: 'external-call-1',
      content: [{ type: 'text', text: 'hello' }],
    })
    expect(harness.sessions.flush).toHaveBeenCalledTimes(2)

    harness.dispose()
    expect(harness.registered).toHaveLength(0)
  })

  it('keeps tool execution working when the host durability barrier reports no listener', async () => {
    const harness = traceHarness()
    harness.sessions.flush.mockResolvedValue(false)
    const hook = harness.handlers.get('tools/execute') as (
      exec: unknown,
      next: () => Promise<unknown>,
    ) => Promise<unknown>
    const result = { isError: false, content: [{ type: 'text', text: 'still executed' }] }

    await expect(hook({
      callId: 'flush-unavailable-call',
      name: 'read',
      arguments: {},
      agent: harness.agent,
      signal: new AbortController().signal,
    }, async () => result)).resolves.toBe(result)

    expect(harness.events.some(event => event.type === 'tool/result')).toBe(true)
    expect(harness.ctx.logger.warn).toHaveBeenCalledTimes(1)
    harness.dispose()
  })

  it('keeps ordinary consecutive external MCP calls in one turn without an explicit turn split', async () => {
    const harness = traceHarness()
    const hook = harness.handlers.get('tools/execute') as (
      exec: unknown,
      next: () => Promise<unknown>,
    ) => Promise<unknown>

    for (const [index, name] of ['read', 'grep', 'read'].entries()) {
      await hook({
        callId: `gpt-continuous-${index + 1}`,
        name,
        arguments: { probe: index + 1 },
        agent: harness.agent,
        signal: new AbortController().signal,
      }, async () => ({ isError: false, content: [{ type: 'text', text: `result-${index + 1}` }] }))
    }

    const starts = harness.events.filter(event => event.type === 'turn/start')
    const stepStarts = harness.events.filter(event => event.type === 'step/start')
    const assistantMessages = harness.events.filter(event => event.type === 'assistant/message')
    const calls = harness.events.filter(event => event.type === 'tool/call')
    const results = harness.events.filter(event => event.type === 'tool/result')

    expect(starts).toHaveLength(1)
    expect(stepStarts).toHaveLength(1)
    expect(assistantMessages).toHaveLength(3)
    expect(calls).toHaveLength(3)
    expect(results).toHaveLength(3)
    expect(assistantMessages.map(event => event.data.turn)).toEqual([1, 1, 1])
    expect(assistantMessages.map(event => event.data.step)).toEqual([1, 1, 1])
    expect(harness.sessions.flush).toHaveBeenCalledTimes(6)
    for (const event of assistantMessages) {
      const message = event.data.message as { source: unknown; content: Array<{ type: string; text?: string }> }
      expect(message.source).toMatchObject({ provider: 'mcp-external', model: 'MCP-外部调用' })
      expect(message.content).toHaveLength(1)
      expect(message.content[0]?.type).toBe('tool-call')
      expect(event.data.stream).toEqual([])
    }

    harness.dispose()
  })

  it('closes and flushes an idle external batch during graceful plugin disposal', async () => {
    const harness = traceHarness()
    const hook = harness.handlers.get('tools/execute') as (
      exec: unknown,
      next: () => Promise<unknown>,
    ) => Promise<unknown>

    await hook({
      callId: 'shutdown-completed-call',
      name: 'read',
      arguments: {},
      agent: harness.agent,
      signal: new AbortController().signal,
    }, async () => ({ isError: false, content: [{ type: 'text', text: 'completed' }] }))

    expect(harness.events.some(event => event.type === 'turn/end')).toBe(false)
    await harness.dispose()

    expect(harness.events.map(event => event.type).slice(-2)).toEqual(['step/end', 'turn/end'])
    expect(harness.events.filter(event => event.type === 'turn/end')).toHaveLength(1)
    expect(harness.sessions.flush).toHaveBeenCalledTimes(3)
  })

  it('repairs an interrupted external tool call before a resumed Agent accepts new work', async () => {
    const seedEvents: StoredEvent[] = [
      { type: 'turn/start', data: { turn: 1 }, seq: 1 },
      { type: 'step/start', data: { turn: 1, step: 1 }, seq: 2 },
      {
        type: 'assistant/message',
        data: {
          turn: 1,
          step: 1,
          message: {
            id: 'interrupted-assistant-message',
            role: 'assistant',
            source: { kind: 'model', provider: 'mcp-external', model: 'MCP-外部调用' },
            content: [
              { type: 'text', text: 'MCP-外部调用' },
              { type: 'tool-call', id: 'interrupted-call', name: 'pwsh', arguments: '{}' },
            ],
          },
          stream: [{ type: 'text-chunks', time0: 1, index: 0, dt: [], texts: ['MCP-外部调用'] }],
        },
        seq: 3,
      },
      { type: 'tool/call', data: { turn: 1, step: 1, callId: 'interrupted-call', name: 'pwsh', arguments: '{}' }, seq: 4 },
    ]
    const harness = traceHarness(seedEvents)
    const onCreated = harness.handlers.get('agent/created') as (payload: unknown) => Promise<void>
    await onCreated({ agent: harness.agent, source: 'resume' })

    const recoveredResult = harness.events.find(event => event.type === 'tool/result')
    expect(recoveredResult?.data).toMatchObject({
      message: {
        toolCallId: 'interrupted-call',
        isError: true,
      },
      error: { name: 'ExternalToolInterruptedError', code: 'MCP_EXTERNAL_INTERRUPTED' },
    })
    expect(harness.events.filter(event => event.type === 'turn/end').map(event => event.data)).toEqual([
      { turn: 1, reason: { kind: 'interrupted' } },
    ])
    expect(harness.sessions.flush).toHaveBeenCalledTimes(1)

    const hook = harness.handlers.get('tools/execute') as (
      exec: unknown,
      next: () => Promise<unknown>,
    ) => Promise<unknown>
    await hook({
      callId: 'after-restore-call',
      name: 'read',
      arguments: {},
      agent: harness.agent,
      signal: new AbortController().signal,
    }, async () => ({ isError: false, content: [{ type: 'text', text: 'recovered process call' }] }))

    expect(harness.events.filter(event => event.type === 'turn/start').map(event => event.data.turn)).toEqual([1, 2])
    expect(harness.events.filter(event => event.type === 'tool/result').map(event => {
      const message = event.data.message as { toolCallId?: string }
      return message.toolCallId
    })).toEqual(['interrupted-call', 'after-restore-call'])

    const traceTool = harness.registered[0] as {
      execute(args: { role: 'user'; content: string }, exec: { agent: typeof harness.agent; signal: AbortSignal }): Promise<unknown>
    }
    await expect(traceTool.execute(
      { role: 'user', content: 'Continue after reopening' },
      { agent: harness.agent, signal: new AbortController().signal },
    )).resolves.toMatchObject({ ok: true, role: 'user', turn: 3 })

    harness.dispose()
  })

  it('closes a resumed external turn when the last tool result was saved but turn/end was not', async () => {
    const seedEvents: StoredEvent[] = [
      { type: 'turn/start', data: { turn: 1 }, seq: 1 },
      { type: 'step/start', data: { turn: 1, step: 1 }, seq: 2 },
      {
        type: 'assistant/message',
        data: {
          turn: 1,
          step: 1,
          message: {
            id: 'completed-assistant-message',
            role: 'assistant',
            source: { kind: 'model', provider: 'mcp-external', model: 'MCP-外部调用' },
            content: [{ type: 'tool-call', id: 'completed-call', name: 'read', arguments: '{}' }],
          },
          stream: [],
        },
        seq: 3,
      },
      { type: 'tool/call', data: { turn: 1, step: 1, callId: 'completed-call', name: 'read', arguments: '{}' }, seq: 4 },
      {
        type: 'tool/result',
        data: { turn: 1, step: 1, message: { id: 'completed-result', role: 'tool', toolCallId: 'completed-call', content: [{ type: 'text', text: 'ok' }] } },
        seq: 5,
      },
    ]
    const harness = traceHarness(seedEvents)
    const onCreated = harness.handlers.get('agent/created') as (payload: unknown) => Promise<void>

    await onCreated({ agent: harness.agent, source: 'resume' })

    expect(harness.events.filter(event => event.type === 'tool/result')).toHaveLength(1)
    expect(harness.events.filter(event => event.type === 'step/end')).toHaveLength(1)
    expect(harness.events.filter(event => event.type === 'turn/end').map(event => event.data)).toEqual([
      { turn: 1, reason: { kind: 'interrupted' } },
    ])
    expect(harness.sessions.flush).toHaveBeenCalledTimes(1)
    harness.dispose()
  })

  it('also repairs an interrupted external turn during DSH startup auto-resume', async () => {
    const harness = traceHarness([
      { type: 'turn/start', data: { turn: 1 }, seq: 1 },
      { type: 'step/start', data: { turn: 1, step: 1 }, seq: 2 },
      {
        type: 'assistant/message',
        data: {
          turn: 1,
          step: 1,
          message: {
            id: 'startup-interrupted-message',
            role: 'assistant',
            source: { kind: 'model', provider: 'mcp-external', model: 'MCP-外部调用' },
            content: [{ type: 'tool-call', id: 'startup-interrupted-call', name: 'read', arguments: '{}' }],
          },
          stream: [],
        },
        seq: 3,
      },
      { type: 'tool/call', data: { turn: 1, step: 1, callId: 'startup-interrupted-call', name: 'read', arguments: '{}' }, seq: 4 },
    ])
    const onCreated = harness.handlers.get('agent/created') as (payload: unknown) => Promise<void>

    await onCreated({ agent: harness.agent, source: 'startup' })

    expect(harness.events.some(event => event.type === 'tool/result'
      && (event.data.message as { toolCallId?: string }).toolCallId === 'startup-interrupted-call')).toBe(true)
    expect(harness.events.some(event => event.type === 'turn/end'
      && (event.data.reason as { kind?: string }).kind === 'interrupted')).toBe(true)
    harness.dispose()
  })

  it('repairs a stale external step appended after turn/end before accepting a new MCP call', async () => {
    const harness = traceHarness([
      { type: 'turn/start', data: { turn: 1 }, seq: 1 },
      { type: 'step/start', data: { turn: 1, step: 1 }, seq: 2 },
      { type: 'step/end', data: { turn: 1, step: 1 }, seq: 3 },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } }, seq: 4 },
      { type: 'step/start', data: { turn: 1, step: 2 }, seq: 5 },
      {
        type: 'assistant/message',
        data: {
          turn: 1,
          step: 2,
          message: {
            id: 'stale-step-external-message',
            role: 'assistant',
            source: { kind: 'model', provider: 'mcp-external', model: 'MCP-外部调用' },
            content: [{ type: 'tool-call', id: 'stale-step-call', name: 'read', arguments: '{}' }],
          },
          stream: [],
        },
        seq: 6,
      },
      { type: 'tool/call', data: { turn: 1, step: 2, callId: 'stale-step-call', name: 'read', arguments: '{}' }, seq: 7 },
      {
        type: 'tool/result',
        data: { turn: 1, step: 2, message: { id: 'stale-step-result', role: 'tool', toolCallId: 'stale-step-call', content: [{ type: 'text', text: 'ok' }] } },
        seq: 8,
      },
    ])
    const hook = harness.handlers.get('tools/execute') as (
      exec: unknown,
      next: () => Promise<unknown>,
    ) => Promise<unknown>

    await hook({
      callId: 'fresh-call-after-orphaned-step',
      name: 'read',
      arguments: {},
      agent: harness.agent,
      signal: new AbortController().signal,
    }, async () => ({ isError: false, content: [{ type: 'text', text: 'fresh turn' }] }))

    const repairIndex = harness.events.findIndex(event => event.type === 'step/end' && event.data.turn === 1 && event.data.step === 2)
    const nextTurnIndex = harness.events.findIndex(event => event.type === 'turn/start' && event.data.turn === 2)
    expect(repairIndex).toBeGreaterThan(0)
    expect(nextTurnIndex).toBeGreaterThan(repairIndex)
    expect(harness.events.filter(event => event.type === 'turn/end').map(event => event.data.turn)).toEqual([1])
    harness.dispose()
  })

  it('writes an interrupted result before closing a stale orphaned step during resume', async () => {
    const harness = traceHarness([
      { type: 'turn/start', data: { turn: 1 }, seq: 1 },
      { type: 'step/start', data: { turn: 1, step: 1 }, seq: 2 },
      { type: 'step/end', data: { turn: 1, step: 1 }, seq: 3 },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } }, seq: 4 },
      { type: 'step/start', data: { turn: 1, step: 2 }, seq: 5 },
      {
        type: 'assistant/message',
        data: {
          turn: 1,
          step: 2,
          message: {
            id: 'orphaned-pending-message',
            role: 'assistant',
            source: { kind: 'model', provider: 'mcp-external', model: 'MCP-外部调用' },
            content: [{ type: 'tool-call', id: 'orphaned-pending-call', name: 'pwsh', arguments: '{}' }],
          },
          stream: [],
        },
        seq: 6,
      },
      { type: 'tool/call', data: { turn: 1, step: 2, callId: 'orphaned-pending-call', name: 'pwsh', arguments: '{}' }, seq: 7 },
    ])
    const onCreated = harness.handlers.get('agent/created') as (payload: unknown) => Promise<void>

    await onCreated({ agent: harness.agent, source: 'resume' })

    const repaired = harness.events.find(event => event.type === 'tool/result'
      && (event.data.message as { toolCallId?: string }).toolCallId === 'orphaned-pending-call')
    const stepEnd = harness.events.find(event => event.type === 'step/end' && event.data.turn === 1 && event.data.step === 2)
    expect(repaired?.data.error).toMatchObject({ code: 'MCP_EXTERNAL_INTERRUPTED' })
    expect(stepEnd).toBeDefined()
    expect(harness.events.filter(event => event.type === 'turn/end')).toHaveLength(1)
    harness.dispose()
  })

  it('repairs an orphaned step before session_add_text_message opens a new user turn', async () => {
    const harness = traceHarness([
      { type: 'turn/start', data: { turn: 1 }, seq: 1 },
      { type: 'step/start', data: { turn: 1, step: 1 }, seq: 2 },
      { type: 'step/end', data: { turn: 1, step: 1 }, seq: 3 },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } }, seq: 4 },
      { type: 'step/start', data: { turn: 1, step: 2 }, seq: 5 },
      {
        type: 'assistant/message',
        data: {
          turn: 1,
          step: 2,
          message: {
            id: 'orphaned-step-message',
            role: 'assistant',
            source: { kind: 'model', provider: 'mcp-external', model: 'MCP-外部调用' },
            content: [{ type: 'tool-call', id: 'orphaned-step-call', name: 'read', arguments: '{}' }],
          },
          stream: [],
        },
        seq: 6,
      },
      { type: 'tool/call', data: { turn: 1, step: 2, callId: 'orphaned-step-call', name: 'read', arguments: '{}' }, seq: 7 },
      { type: 'tool/result', data: { turn: 1, step: 2, message: { toolCallId: 'orphaned-step-call' } }, seq: 8 },
    ])
    const traceTool = harness.registered[0] as {
      execute(args: { role: 'user'; content: string }, exec: { agent: typeof harness.agent; signal: AbortSignal }): Promise<unknown>
    }

    const result = await traceTool.execute(
      { role: 'user', content: 'Next request after reopening' },
      { agent: harness.agent, signal: new AbortController().signal },
    )

    expect(result).toMatchObject({ ok: true, role: 'user', turn: 2 })
    const repairIndex = harness.events.findIndex(event => event.type === 'step/end' && event.data.turn === 1 && event.data.step === 2)
    const nextTurnIndex = harness.events.findIndex(event => event.type === 'turn/start' && event.data.turn === 2)
    expect(repairIndex).toBeGreaterThan(0)
    expect(nextTurnIndex).toBeGreaterThan(repairIndex)
    harness.dispose()
  })

  // Disabled: live DSH inbox delivery/claim behavior has no end-to-end test environment.
  it('closes the external batch before DSH consumes a queued next-turn inbox message', async () => {
    const harness = traceHarness()
    const hook = harness.handlers.get('tools/execute') as (
      exec: unknown,
      next: () => Promise<unknown>,
    ) => Promise<unknown>

    await hook({
      callId: 'external-before-next-turn',
      name: 'read',
      arguments: {},
      agent: harness.agent,
      signal: new AbortController().signal,
    }, async () => {
      harness.agent.session.append([['agent/inbox/spliced', {
        target: 'next-turn',
        start: 0,
        inserted: [{ id: 'queued-user-message', role: 'user', content: [] }],
      }]])
      return { isError: false, content: [{ type: 'text', text: 'ok' }] }
    })

    expect(harness.events.map(event => event.type)).toEqual([
      'turn/start',
      'step/start',
      'assistant/message',
      'tool/call',
      'agent/inbox/spliced',
      'tool/result',
      'step/end',
      'turn/end',
    ])

    harness.agent.session.append([
      ['turn/start', { turn: 2 }],
      ['step/start', { turn: 2, step: 1 }],
      ['user/message', { id: 'queued-user-message', role: 'user', content: [] }],
      ['step/end', { turn: 2, step: 1 }],
      ['turn/end', { turn: 2, reason: { kind: 'completed' } }],
    ])

    await hook({
      callId: 'external-after-next-turn',
      name: 'read',
      arguments: {},
      agent: harness.agent,
      signal: new AbortController().signal,
    }, async () => ({ isError: false, content: [{ type: 'text', text: 'next' }] }))

    expect(harness.events.filter(event => event.type === 'turn/start').map(event => event.data.turn)).toEqual([1, 2, 3])
    expect(harness.events.filter(event => event.type === 'turn/end').map(event => event.data.turn)).toEqual([1, 2])
    harness.dispose()
  })

  it('also closes when the next-turn inbox event lands after tool/result', async () => {
    const harness = traceHarness()
    const hook = harness.handlers.get('tools/execute') as (
      exec: unknown,
      next: () => Promise<unknown>,
    ) => Promise<unknown>
    const readSession = harness.ctx.sessionQuery.readSession.bind(harness.ctx.sessionQuery)
    let reads = 0
    harness.ctx.sessionQuery.readSession = async sessionId => {
      const snapshot = await readSession(sessionId)
      reads += 1
      if (reads === 2) {
        harness.agent.session.append([['agent/inbox/spliced', {
          target: 'next-turn',
          start: 0,
          inserted: [{ id: 'late-user-message', role: 'user', content: [] }],
        }]])
        return { events: [...harness.events] }
      }
      return snapshot
    }

    await hook({
      callId: 'external-late-inbox',
      name: 'read',
      arguments: {},
      agent: harness.agent,
      signal: new AbortController().signal,
    }, async () => ({ isError: false, content: [{ type: 'text', text: 'ok' }] }))

    const resultIndex = harness.events.findIndex(event => event.type === 'tool/result')
    const inboxIndex = harness.events.findIndex(event => event.type === 'agent/inbox/spliced')
    const endIndex = harness.events.findIndex(event => event.type === 'turn/end')
    expect(resultIndex).toBeGreaterThanOrEqual(0)
    expect(inboxIndex).toBeGreaterThan(resultIndex)
    expect(endIndex).toBeGreaterThan(inboxIndex)
    harness.dispose()
  })

  it('closes an idle external batch as soon as a new DSH inbox message arrives', async () => {
    const harness = traceHarness()
    const hook = harness.handlers.get('tools/execute') as (
      exec: unknown,
      next: () => Promise<unknown>,
    ) => Promise<unknown>
    const inboxInserted = harness.handlers.get('agent/inbox/inserted') as (payload: unknown) => void

    await hook({
      callId: 'external-before-inbox',
      name: 'read',
      arguments: {},
      agent: harness.agent,
      signal: new AbortController().signal,
    }, async () => ({ isError: false, content: [{ type: 'text', text: 'ok' }] }))

    expect(harness.events.some(event => event.type === 'turn/end')).toBe(false)
    harness.agent.session.append([['agent/inbox/spliced', {
      target: 'next-turn',
      start: 0,
      inserted: [{ id: 'queued-after-external', role: 'user', content: [] }],
    }]])
    inboxInserted({
      agent: harness.agent,
      message: { id: 'queued-after-external', role: 'user', content: [] },
    })

    await vi.waitFor(() => expect(harness.events.filter(event => event.type === 'turn/end')).toHaveLength(1))
    expect(harness.events.filter(event => event.type === 'turn/start').map(event => event.data.turn)).toEqual([1])
    expect(harness.events.filter(event => event.type === 'turn/end').map(event => event.data.turn)).toEqual([1])
    expect(harness.events.at(-1)?.type).toBe('turn/end')

    await hook({
      callId: 'external-after-inbox',
      name: 'read',
      arguments: {},
      agent: harness.agent,
      signal: new AbortController().signal,
    }, async () => ({ isError: false, content: [{ type: 'text', text: 'next' }] }))
    expect(harness.events.filter(event => event.type === 'turn/start').map(event => event.data.turn)).toEqual([1, 2])
    harness.dispose()
  })

  it('does not close an external batch for an approval/control inbox notice', async () => {
    const harness = traceHarness()
    const hook = harness.handlers.get('tools/execute') as (
      exec: unknown,
      next: () => Promise<unknown>,
    ) => Promise<unknown>
    const inboxInserted = harness.handlers.get('agent/inbox/inserted') as (payload: unknown) => void

    await hook({
      callId: 'external-before-approval',
      name: 'read',
      arguments: {},
      agent: harness.agent,
      signal: new AbortController().signal,
    }, async () => ({ isError: false, content: [{ type: 'text', text: 'ok' }] }))

    harness.agent.session.append([['agent/inbox/spliced', {
      target: 'next-turn',
      start: 0,
      inserted: [{ id: 'approval-control', role: 'user', source: { kind: 'approval' }, content: [] }],
    }]])
    inboxInserted({
      agent: harness.agent,
      message: { id: 'approval-control', role: 'user', source: { kind: 'approval' }, content: [] },
    })

    await new Promise(resolve => setTimeout(resolve, 20))
    expect(harness.events.some(event => event.type === 'turn/end')).toBe(false)
    expect(harness.events.filter(event => event.type === 'tool/call')).toHaveLength(1)
    harness.dispose()
  })

  it('defers closing an external batch until its in-flight tool result is durable', async () => {
    const harness = traceHarness()
    const hook = harness.handlers.get('tools/execute') as (
      exec: unknown,
      next: () => Promise<unknown>,
    ) => Promise<unknown>
    const inboxInserted = harness.handlers.get('agent/inbox/inserted') as (payload: unknown) => void
    let settleTool!: (value: unknown) => void
    const toolResult = new Promise(resolve => { settleTool = resolve })

    const running = hook({
      callId: 'external-in-flight',
      name: 'read',
      arguments: {},
      agent: harness.agent,
      signal: new AbortController().signal,
    }, () => toolResult)

    await vi.waitFor(() => expect(harness.events.some(event => event.type === 'tool/call')).toBe(true))
    inboxInserted({
      agent: harness.agent,
      message: { id: 'queued-during-tool', role: 'user', content: [] },
    })
    expect(harness.events.some(event => event.type === 'turn/end')).toBe(false)

    settleTool({ isError: false, content: [{ type: 'text', text: 'finished' }] })
    await running
    expect(harness.events.at(-1)?.type).toBe('turn/end')
    expect(harness.events.filter(event => event.type === 'turn/end')).toHaveLength(1)
    harness.dispose()
  })

  it('persists DSH 0.3 structured error identity on the external tool result', async () => {
    const harness = traceHarness()
    const hook = harness.handlers.get('tools/execute') as (
      exec: unknown,
      next: () => Promise<unknown>,
    ) => Promise<unknown>
    const info = { name: 'ToolPolicyError', code: 'TOOL_DENIED', reason: 'denied by policy' }

    await hook({
      callId: 'external-call-error',
      name: 'write',
      arguments: { file_path: 'README.md', content: 'x' },
      agent: harness.agent,
      signal: new AbortController().signal,
    }, async () => ({
      isError: true,
      error: { message: 'denied', info },
      content: [{ type: 'text', text: 'denied' }],
    }))

    const result = harness.events.find((event) => event.type === 'tool/result')
    expect(result?.data.error).toEqual(info)
    expect(result?.data.message).toMatchObject({
      isError: true,
      content: [{ type: 'text', text: 'denied' }],
    })
    harness.dispose()
  })

  it('keeps a multi-call batch open when a tool fails and stale inbox state exists', async () => {
    const harness = traceHarness([
      {
        type: 'agent/inbox/spliced',
        data: { inserted: [{ id: 'stale-approval-item' }] },
        seq: 1,
      },
    ])
    const hook = harness.handlers.get('tools/execute') as (
      exec: unknown,
      next: () => Promise<unknown>,
    ) => Promise<unknown>

    await hook({
      callId: 'external-call-before-failure',
      name: 'read',
      arguments: {},
      agent: harness.agent,
      signal: new AbortController().signal,
    }, async () => ({ isError: false, content: [{ type: 'text', text: 'first result' }] }))

    await expect(hook({
      callId: 'external-call-failed',
      name: 'read',
      arguments: {},
      agent: harness.agent,
      signal: new AbortController().signal,
    }, async () => {
      throw new Error('simulated tool failure')
    })).rejects.toThrow('simulated tool failure')

    expect(harness.events.some(event => event.type === 'tool/result')).toBe(true)
    expect(harness.events.filter(event => event.type === 'tool/call')).toHaveLength(2)
    expect(harness.events.filter(event => event.type === 'turn/start')).toHaveLength(1)
    expect(harness.events.some(event => event.type === 'turn/end')).toBe(false)
    await harness.dispose()
  })

  it('serializes trace writes across separately resolved NPM and local module copies', async () => {
    const first = traceHarness()
    const secondHandlers = new Map<string, (...args: unknown[]) => unknown>()
    const secondContext = {
      tools: first.ctx.tools,
      sessionQuery: first.ctx.sessionQuery,
      get: first.ctx.get,
      on(name: string, handler: (...args: unknown[]) => unknown) {
        secondHandlers.set(name, handler)
        return () => secondHandlers.delete(name)
      },
      logger: first.ctx.logger,
    }
    vi.resetModules()
    const secondModule = await import('../src/mcp/trace.js')
    const secondAgent = { ...first.agent }
    const disposeSecond = secondModule.installTrace(
      secondContext as unknown as Parameters<typeof secondModule.installTrace>[0],
      () => first.config,
    )
    const firstHook = first.handlers.get('tools/execute') as (
      exec: unknown,
      next: () => Promise<unknown>,
    ) => Promise<unknown>
    const secondHook = secondHandlers.get('tools/execute') as (
      exec: unknown,
      next: () => Promise<unknown>,
    ) => Promise<unknown>
    const makeExec = (callId: string, agent: typeof first.agent) => ({
      callId,
      name: 'read',
      arguments: { file_path: `${callId}.txt` },
      agent,
      signal: new AbortController().signal,
    })
    const result = {
      isError: false,
      value: { text: 'ok' },
      content: [{ type: 'text', text: 'ok' }],
    }

    try {
      await Promise.all([
        firstHook(makeExec('npm-copy-call', first.agent), async () => result),
        secondHook(makeExec('local-copy-call', secondAgent), async () => result),
      ])

      expect(first.events.filter(event => event.type === 'turn/start')).toHaveLength(1)
      expect(first.events.filter(event => event.type === 'tool/call')).toHaveLength(2)
    } finally {
      disposeSecond()
      first.dispose()
    }
  })

  it('does not duplicate turn/start when the session snapshot begins mid-turn', async () => {
    const harness = traceHarness()
    harness.events.push(
      { type: 'tool/result', data: { turn: 1, step: 1, message: { toolCallId: 'previous-call' } }, seq: 1 },
    )
    const hook = harness.handlers.get('tools/execute') as (
      exec: unknown,
      next: () => Promise<unknown>,
    ) => Promise<unknown>

    await hook({
      callId: 'after-corruption',
      name: 'read',
      arguments: {},
      agent: harness.agent,
      signal: new AbortController().signal,
    }, async () => ({ isError: false, content: [{ type: 'text', text: 'ok' }] }))

    expect(harness.events.filter(event => event.type === 'turn/start')).toHaveLength(0)
    expect(harness.events.filter(event => event.type === 'tool/call')).toHaveLength(1)
    expect(harness.ctx.logger.warn).not.toHaveBeenCalled()
    harness.dispose()
  })

  it('does not reopen a turn after its turn/end when later events carry stale turn coordinates', async () => {
    const seedEvents: StoredEvent[] = [
      { type: 'turn/start', data: { turn: 1 }, seq: 1 },
      { type: 'step/start', data: { turn: 1, step: 1 }, seq: 2 },
      {
        type: 'assistant/message',
        data: {
          turn: 1,
          step: 1,
          message: {
            id: 'first-external-message',
            role: 'assistant',
            source: { kind: 'model', provider: 'mcp-external', model: 'MCP-外部调用' },
            content: [{ type: 'tool-call', id: 'first-call', name: 'read', arguments: '{}' }],
          },
          stream: [],
        },
        seq: 3,
      },
      { type: 'tool/call', data: { turn: 1, step: 1, callId: 'first-call', name: 'read', arguments: '{}' }, seq: 4 },
      { type: 'tool/result', data: { turn: 1, step: 1, message: { toolCallId: 'first-call' } }, seq: 5 },
      { type: 'step/end', data: { turn: 1, step: 1 }, seq: 6 },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } }, seq: 7 },
      // Simulate a stale external event appended after an explicit close by an
      // earlier implementation. It must not reopen the already-ended turn.
      {
        type: 'assistant/message',
        data: {
          turn: 1,
          step: 1,
          message: {
            id: 'stale-external-message',
            role: 'assistant',
            source: { kind: 'model', provider: 'mcp-external', model: 'MCP-外部调用' },
            content: [{ type: 'tool-call', id: 'stale-call', name: 'grep', arguments: '{}' }],
          },
          stream: [],
        },
        seq: 8,
      },
      { type: 'tool/call', data: { turn: 1, step: 1, callId: 'stale-call', name: 'grep', arguments: '{}' }, seq: 9 },
    ]
    const harness = traceHarness(seedEvents)
    const hook = harness.handlers.get('tools/execute') as (
      exec: unknown,
      next: () => Promise<unknown>,
    ) => Promise<unknown>

    await hook({
      callId: 'fresh-call-after-close',
      name: 'read',
      arguments: {},
      agent: harness.agent,
      signal: new AbortController().signal,
    }, async () => ({ isError: false, content: [{ type: 'text', text: 'fresh turn' }] }))

    expect(harness.events.filter(event => event.type === 'turn/start').map(event => event.data.turn)).toEqual([1, 2])
    const freshMessage = harness.events.find(event =>
      event.type === 'assistant/message'
      && (event.data.message as { content?: Array<{ id?: string }> }).content?.some(block => block.id === 'fresh-call-after-close'),
    )
    expect(freshMessage?.data.turn).toBe(2)
    expect(harness.events.filter(event => event.type === 'turn/end').map(event => event.data.turn)).toEqual([1])
    harness.dispose()
  })

  it('ignores a repeated same-turn start already present in the event window', async () => {
    const harness = traceHarness()
    harness.events.push(
      { type: 'turn/start', data: { turn: 1 }, seq: 1 },
      { type: 'step/start', data: { turn: 1, step: 1 }, seq: 2 },
      { type: 'turn/start', data: { turn: 1 }, seq: 3 },
    )
    const hook = harness.handlers.get('tools/execute') as (
      exec: unknown,
      next: () => Promise<unknown>,
    ) => Promise<unknown>

    await hook({
      callId: 'after-duplicate',
      name: 'read',
      arguments: {},
      agent: harness.agent,
      signal: new AbortController().signal,
    }, async () => ({ isError: false, content: [{ type: 'text', text: 'ok' }] }))

    expect(harness.events.filter(event => event.type === 'turn/start')).toHaveLength(2)
    expect(harness.events.filter(event => event.type === 'tool/call')).toHaveLength(1)
    expect(harness.ctx.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('invalid lifecycle boundaries'),
      expect.stringContaining('session-trace-test-'),
      3,
      expect.stringContaining('duplicate turn/start'),
    )
    harness.dispose()
  })

  it('records a GPT tool call received while DSH is running, after the wake-up turn closes', async () => {
    const harness = traceHarness([
      { type: 'turn/start', data: { turn: 1 }, seq: 1 },
      { type: 'step/start', data: { turn: 1, step: 1 }, seq: 2 },
      { type: 'step/end', data: { turn: 1, step: 1 }, seq: 3 },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } }, seq: 4 },
      { type: 'turn/start', data: { turn: 2 }, seq: 5 },
      { type: 'step/start', data: { turn: 2, step: 1 }, seq: 6 },
      { type: 'assistant/attempt', data: { turn: 2, step: 1 }, seq: 7 },
    ])
    const hook = harness.handlers.get('tools/execute') as (
      exec: unknown,
      next: () => Promise<unknown>,
    ) => Promise<unknown>
    const inboxInserted = harness.handlers.get('agent/inbox/inserted') as (payload: unknown) => void

    // Establish an external batch in the active DSH turn before the inbox
    // wake-up arrives, matching the real overlap that caused turn reuse.
    await hook({
      callId: 'gpt-before-wakeup',
      name: 'pwsh',
      arguments: { command: 'Get-Date' },
      agent: harness.agent,
      signal: new AbortController().signal,
    }, async () => ({ isError: false, content: [{ type: 'text', text: 'before wake-up' }] }))

    harness.agent.status = 'running'
    const wakeupMessage = { id: 'job-wakeup', role: 'user', source: { kind: 'tool-jobs' }, content: [] }
    harness.agent.session.append([['agent/inbox/spliced', {
      target: 'next-turn',
      start: 0,
      inserted: [wakeupMessage],
    }]])
    inboxInserted({ agent: harness.agent, message: wakeupMessage })

    const result = { isError: false, content: [{ type: 'text', text: 'GPT tool result' }] }
    await hook({
      callId: 'gpt-during-wakeup',
      name: 'pwsh',
      arguments: { command: 'Get-Date' },
      agent: harness.agent,
      signal: new AbortController().signal,
    }, async () => {
      // Model retry failure ends the DSH turn while the external tool runs.
      harness.agent.session.append([
        ['step/end', { turn: 2, step: 1 }],
        ['turn/end', { turn: 2, reason: { kind: 'error', error: { code: 'TRANSPORT' } } }],
      ])
      return result
    })

    const assistant = harness.events.find(event =>
      event.type === 'assistant/message'
      && (event.data.message as { content?: Array<{ id?: string }> }).content?.some(block => block.id === 'gpt-during-wakeup'),
    )
    const call = harness.events.find(event => event.type === 'tool/call' && event.data.callId === 'gpt-during-wakeup')
    const toolResult = harness.events.find(event =>
      event.type === 'tool/result' && (event.data.message as { toolCallId?: string }).toolCallId === 'gpt-during-wakeup',
    )
    expect(assistant?.data).toMatchObject({ turn: 3, step: 1 })
    expect(call?.data).toMatchObject({ turn: 3, step: 1 })
    expect(toolResult?.data).toMatchObject({ turn: 3, step: 1 })
    expect(harness.events.filter(event => event.type === 'turn/start').map(event => event.data.turn)).toEqual([1, 2, 3])
    expect(harness.events.filter(event => event.type === 'turn/end').map(event => event.data.turn)).toEqual([1, 2])
    expect(harness.events.filter(event => event.type === 'tool/call').map(event => event.data.callId)).toEqual([
      'gpt-before-wakeup',
      'gpt-during-wakeup',
    ])
    harness.dispose()
  })

  it('keeps the active step and pending calls when DSH repeats turn/start and step/start', async () => {
    const harness = traceHarness([
      { type: 'turn/start', data: { turn: 1 }, seq: 1 },
      { type: 'step/start', data: { turn: 1, step: 1 }, seq: 2 },
      { type: 'step/end', data: { turn: 1, step: 1 }, seq: 3 },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } }, seq: 4 },
      { type: 'turn/start', data: { turn: 2 }, seq: 5 },
      { type: 'step/start', data: { turn: 2, step: 1 }, seq: 6 },
      {
        type: 'assistant/message',
        data: {
          turn: 2,
          step: 1,
          message: {
            source: { provider: 'mcp-external' },
            content: [{ type: 'tool-call', id: 'pending-before-duplicate', name: 'read', arguments: '{}' }],
          },
        },
        seq: 7,
      },
      { type: 'tool/call', data: { turn: 2, step: 1, callId: 'pending-before-duplicate' }, seq: 8 },
      { type: 'turn/start', data: { turn: 2 }, seq: 9 },
      { type: 'step/start', data: { turn: 2, step: 1 }, seq: 10 },
      { type: 'tool/result', data: { turn: 2, step: 1, message: { toolCallId: 'pending-before-duplicate' } }, seq: 11 },
      { type: 'assistant/attempt', data: { turn: 2, step: 1, model: 'no-llm' }, seq: 12 },
      { type: 'step/end', data: { turn: 2, step: 1 }, seq: 13 },
      { type: 'turn/end', data: { turn: 2, reason: { kind: 'error', error: { code: 'TRANSPORT' } } }, seq: 14 },
      { type: 'turn/start', data: { turn: 3 }, seq: 15 },
      { type: 'step/start', data: { turn: 3, step: 1 }, seq: 16 },
    ])
    const hook = harness.handlers.get('tools/execute') as (
      exec: unknown,
      next: () => Promise<unknown>,
    ) => Promise<unknown>

    await hook({
      callId: 'after-no-llm-failure',
      name: 'pwsh',
      arguments: { command: 'Get-Date' },
      agent: harness.agent,
      signal: new AbortController().signal,
    }, async () => ({ isError: false, content: [{ type: 'text', text: 'ok' }] }))

    const newMessage = harness.events.find(event =>
      event.type === 'assistant/message'
      && (event.data.message as { content?: Array<{ id?: string }> }).content?.some(block => block.id === 'after-no-llm-failure'),
    )
    expect(newMessage?.data).toMatchObject({ turn: 3, step: 1 })
    expect(harness.events.filter(event => event.type === 'turn/start').map(event => event.data.turn)).toEqual([1, 2, 2, 3])
    expect(harness.events.filter(event => event.type === 'step/start' && event.data.turn === 3)).toHaveLength(1)
    expect(harness.ctx.logger.warn).toHaveBeenCalled()
    harness.dispose()
  })

  it('serializes concurrent GPT calls received while DSH is running into one valid external turn', async () => {
    const harness = traceHarness([
      { type: 'turn/start', data: { turn: 1 }, seq: 1 },
      { type: 'step/start', data: { turn: 1, step: 1 }, seq: 2 },
      { type: 'step/end', data: { turn: 1, step: 1 }, seq: 3 },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } }, seq: 4 },
    ])
    harness.agent.status = 'running'
    const hook = harness.handlers.get('tools/execute') as (
      exec: unknown,
      next: () => Promise<unknown>,
    ) => Promise<unknown>

    const execute = (callId: string) => hook({
      callId,
      name: 'pwsh',
      arguments: { callId },
      agent: harness.agent,
      signal: new AbortController().signal,
    }, async () => ({ isError: false, content: [{ type: 'text', text: callId }] }))

    await Promise.all([execute('parallel-success'), execute('parallel-second')])

    const calls = harness.events.filter(event => event.type === 'tool/call')
    const results = harness.events.filter(event => event.type === 'tool/result')
    expect(calls).toHaveLength(2)
    expect(results).toHaveLength(2)
    expect(calls.map(event => event.data.turn)).toEqual([2, 2])
    expect(results.map(event => event.data.turn)).toEqual([2, 2])
    expect(harness.events.filter(event => event.type === 'turn/start').map(event => event.data.turn)).toEqual([1, 2])
    harness.dispose()
  })

  it('records a failed GPT tool call received while DSH is running', async () => {
    const harness = traceHarness([
      { type: 'turn/start', data: { turn: 1 }, seq: 1 },
      { type: 'step/start', data: { turn: 1, step: 1 }, seq: 2 },
      { type: 'step/end', data: { turn: 1, step: 1 }, seq: 3 },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } }, seq: 4 },
    ])
    harness.agent.status = 'running'
    const hook = harness.handlers.get('tools/execute') as (
      exec: unknown,
      next: () => Promise<unknown>,
    ) => Promise<unknown>

    await expect(hook({
      callId: 'running-tool-error',
      name: 'pwsh',
      arguments: { command: 'Get-Date' },
      agent: harness.agent,
      signal: new AbortController().signal,
    }, async () => {
      throw Object.assign(new Error('simulated running-call failure'), { code: 'TEST_FAILURE' })
    })).rejects.toThrow('simulated running-call failure')

    const call = harness.events.find(event => event.type === 'tool/call')
    const result = harness.events.find(event => event.type === 'tool/result')
    expect(call?.data).toMatchObject({ callId: 'running-tool-error', turn: 2, step: 1 })
    expect(result?.data).toMatchObject({
      message: { toolCallId: 'running-tool-error', isError: true },
      error: { code: 'TEST_FAILURE' },
    })
    harness.dispose()
  })
})
