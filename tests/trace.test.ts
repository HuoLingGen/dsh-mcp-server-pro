import { describe, expect, it, vi } from 'vitest'

import { installTrace } from '../src/mcp/trace.js'
import type { Config } from '../src/config.js'

interface StoredEvent {
  readonly type: string
  readonly data: Record<string, unknown>
  readonly seq: number
}

function traceHarness(seedEvents: StoredEvent[] = []) {
  const events: StoredEvent[] = [...seedEvents]
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const registered: unknown[] = []
  const session = {
    id: 'session-trace-test',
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
    on(name: string, handler: (...args: unknown[]) => unknown) {
      handlers.set(name, handler)
      return () => handlers.delete(name)
    },
    logger: { warn: vi.fn(), debug: vi.fn() },
  }
  const config = { tools: { trace: true } } as unknown as Config
  const dispose = installTrace(ctx as unknown as Parameters<typeof installTrace>[0], () => config)
  return { agent, config, ctx, dispose, events, handlers, registered }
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
        { type: 'text', text: 'MCP-外部调用' },
        { type: 'tool-call', id: 'external-call-1', name: 'read' },
      ],
    })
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

    harness.dispose()
    expect(harness.registered).toHaveLength(0)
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
    for (const event of assistantMessages) {
      const message = event.data.message as { source: unknown; content: Array<{ type: string; text?: string }> }
      expect(message.source).toMatchObject({ provider: 'mcp-external', model: 'MCP-外部调用' })
      expect(message.content[0]).toEqual({ type: 'text', text: 'MCP-外部调用' })
    }

    harness.dispose()
  })

  it('reuses an interrupted open batch after restore but leaves the orphaned tool call unsettled', async () => {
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

    expect(harness.events.filter(event => event.type === 'turn/start')).toHaveLength(1)
    expect(harness.events.filter(event => event.type === 'tool/result').map(event => {
      const message = event.data.message as { toolCallId?: string }
      return message.toolCallId
    })).toEqual(['after-restore-call'])

    const traceTool = harness.registered[0] as {
      execute(args: { role: 'user'; content: string }, exec: { agent: typeof harness.agent; signal: AbortSignal }): Promise<unknown>
    }
    await expect(traceTool.execute(
      { role: 'user', content: 'Continue after reopening' },
      { agent: harness.agent, signal: new AbortController().signal },
    )).rejects.toThrow('Cannot start a new external user turn while tool calls are unsettled.')

    harness.dispose()
  })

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

  it('serializes trace writes across separately resolved NPM and local module copies', async () => {
    const first = traceHarness()
    const secondHandlers = new Map<string, (...args: unknown[]) => unknown>()
    const secondContext = {
      tools: first.ctx.tools,
      sessionQuery: first.ctx.sessionQuery,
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
    harness.dispose()
  })
})
