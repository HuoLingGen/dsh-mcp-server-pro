import { randomUUID } from 'node:crypto'
import { serviceOf } from '../dsh/types.js'

const TRACE_MESSAGE_TOOL = 'session_add_text_message'
const ENABLE_INBOX_BATCH_BOUNDARY = true
const isTraceMessageTool = (name) => name === TRACE_MESSAGE_TOOL || name === `local@${TRACE_MESSAGE_TOOL}`
// NPM and local-directory installs can resolve this module under different
// URLs in the same DSH process. Module-local queues then fail to serialize
// writes to the same Session and can race while both choose the next turn.
// Symbol.for keeps the coordination state shared across those module copies.
const TRACE_COORDINATION_KEY = Symbol.for('dsh-mcp-server-pro.trace-coordination.v1')
const traceCoordination = globalThis[TRACE_COORDINATION_KEY] ??= {
  busyAgents: new WeakSet(),
  maintenanceQueues: new WeakMap(),
  traceQueues: new Map(),
  flushWarnings: new WeakSet(),
  externalBatches: new Map(),
  pendingInboxMessages: new Map(),
}
traceCoordination.traceQueues ??= new Map()
traceCoordination.flushWarnings ??= new WeakSet()
traceCoordination.externalBatches ??= new Map()
traceCoordination.pendingInboxMessages ??= new Map()
traceCoordination.reportedTraceAnomalies ??= new Set()
const { busyAgents, maintenanceQueues, traceQueues, flushWarnings, externalBatches, pendingInboxMessages } = traceCoordination
const reportedTraceAnomalies = traceCoordination.reportedTraceAnomalies

function withSessionTraceQueue(session, job) {
  const key = session.id
  const previous = traceQueues.get(key) ?? Promise.resolve()
  const current = previous.catch(() => undefined).then(job)
  const settled = current.then(() => undefined, () => undefined)
  traceQueues.set(key, settled)
  void settled.finally(() => {
    if (traceQueues.get(key) === settled) traceQueues.delete(key)
  })
  return current
}

function textBlock(text) {
  return [{ type: 'text', text }]
}

function isNextTurnInboxMessage(message) {
  const sourceKind = typeof message?.source?.kind === 'string' ? message.source.kind.toLowerCase() : ''
  const messageKind = typeof message?.kind === 'string' ? message.kind.toLowerCase() : ''
  if (sourceKind.includes('approval') || messageKind.includes('approval') || message?.type === 'approval') return false
  return message?.role === 'user' || sourceKind === 'tool-jobs'
}

function readBatchState(events) {
  let turn = null
  let step = null
  let lastTurn = 0
  let nextStep = 1
  let pending = new Map()
  let external = false
  let orphanedStep = null
  const pendingInbox = new Set()
  const anomalies = []
  let firstEvent = true

  for (const event of events) {
    const data = event?.data ?? {}
    const isFirstEvent = firstEvent
    firstEvent = false
    // readSession may return a bounded event window rather than the complete
    // raw log. If that window starts mid-turn, recover the active turn/step
    // from the first event carrying those coordinates instead of opening a
    // duplicate turn when the next external tool is traced.
    if (isFirstEvent && turn === null && event?.type !== 'turn/start' && event?.type !== 'turn/end'
      && Number.isSafeInteger(data.turn)) {
      turn = data.turn
      lastTurn = Math.max(lastTurn, data.turn)
      if (Number.isSafeInteger(data.step)) {
        step = data.step
        nextStep = data.step + 1
      }
    }
    switch (event?.type) {
      case 'agent/inbox/spliced':
        if (data.target === 'next-turn') {
          for (const message of Array.isArray(data.inserted) ? data.inserted : []) {
            if (typeof message?.id === 'string' && isNextTurnInboxMessage(message)) {
              pendingInbox.add(message.id)
            }
          }
          if (Number.isSafeInteger(data.removedCount) && data.removedCount > 0
            && (!Array.isArray(data.inserted) || data.inserted.length === 0)) {
            pendingInbox.clear()
          }
        }
        break
      case 'user/message':
        if (typeof data.id === 'string') pendingInbox.delete(data.id)
        break
      case 'turn/start':
        if (turn === data.turn) {
          anomalies.push(`duplicate turn/start for open turn ${String(data.turn)}`)
          break
        }
        if (turn !== null) {
          throw new Error(`Cannot append a new trace turn while turn ${turn} is still open.`)
        }
        // A bounded snapshot can begin at a later turn's start event.
        if (isFirstEvent && lastTurn === 0 && Number.isSafeInteger(event?.seq) && event.seq > 1
          && Number.isSafeInteger(data.turn) && data.turn > 1) {
          lastTurn = data.turn - 1
        }
        if (!Number.isSafeInteger(data.turn) || data.turn !== lastTurn + 1) {
          throw new Error(`Cannot append trace turn ${String(data.turn)}; expected ${lastTurn + 1}.`)
        }
        turn = data.turn
        step = null
        lastTurn = data.turn
        nextStep = 1
        pending = new Map()
        external = false
        orphanedStep = null
        break
      case 'step/start':
        if (turn === data.turn) {
          if (step === data.step) {
            anomalies.push(`duplicate step/start for open turn ${String(data.turn)} step ${String(data.step)}`)
            break
          }
          if (step !== null) {
            anomalies.push(`overlapping step/start for turn ${String(data.turn)}: ${String(step)} -> ${String(data.step)}`)
            break
          }
          if (!Number.isSafeInteger(data.step) || data.step !== nextStep) {
            anomalies.push(`unexpected step/start for turn ${String(data.turn)}: got ${String(data.step)}, expected ${nextStep}`)
            break
          }
          step = data.step
          nextStep = data.step + 1
          pending = new Map()
        } else if (turn === null && Number.isSafeInteger(data.turn) && data.turn <= lastTurn) {
          // Older trace versions could append step/start after turn/end while
          // accidentally reusing the closed turn number. Track this as an
          // orphaned step, never as a reopened turn.
          orphanedStep = { turn: data.turn, step: data.step, pending: new Map(), external: false }
        }
        break
      case 'assistant/message':
        if (turn === data.turn && step === data.step) {
          const isExternal = data.message?.source?.provider === 'mcp-external'
          if (isExternal) external = true
          for (const block of data.message?.content ?? []) {
            if (block?.type === 'tool-call' && typeof block.id === 'string') {
              pending.set(block.id, {
                name: block.name,
                arguments: block.arguments,
                started: false,
                external: isExternal,
              })
            }
          }
        } else if (turn === null && orphanedStep?.turn === data.turn && orphanedStep.step === data.step) {
          const isExternal = data.message?.source?.provider === 'mcp-external'
          if (isExternal) orphanedStep.external = true
          for (const block of data.message?.content ?? []) {
            if (block?.type === 'tool-call' && typeof block.id === 'string') {
              orphanedStep.pending.set(block.id, {
                name: block.name,
                arguments: block.arguments,
                started: false,
                external: isExternal,
              })
            }
          }
        }
        break
      case 'tool/call':
        if (turn === data.turn && step === data.step) {
          const item = pending.get(data.callId)
          if (item) item.started = true
        } else if (turn === null && orphanedStep?.turn === data.turn && orphanedStep.step === data.step) {
          const item = orphanedStep.pending.get(data.callId)
          if (item) item.started = true
        }
        break
      case 'tool/result':
        if (turn === data.turn && step === data.step) pending.delete(data.message?.toolCallId)
        else if (turn === null && orphanedStep?.turn === data.turn && orphanedStep.step === data.step) {
          orphanedStep.pending.delete(data.message?.toolCallId)
        }
        break
      case 'step/end':
        if (turn === data.turn && step === data.step) {
          step = null
          pending = new Map()
        } else if (turn === null && orphanedStep?.turn === data.turn && orphanedStep.step === data.step) {
          orphanedStep = null
        }
        break
      case 'turn/end':
        if (Number.isSafeInteger(data.turn)) lastTurn = Math.max(lastTurn, data.turn)
        if (turn === data.turn) {
          turn = null
          step = null
          pending = new Map()
          external = false
        }
        if (orphanedStep?.turn === data.turn) orphanedStep = null
        break
    }
  }

  return { turn, step, lastTurn, nextTurn: lastTurn + 1, nextStep, pending, external, orphanedStep, pendingInbox, anomalies, lastSeq: events.at(-1)?.seq ?? 0 }
}

function startBatch(state) {
  const turn = state.turn ?? state.nextTurn
  const step = state.step ?? (state.turn === null ? 1 : state.nextStep)
  const events = []
  if (state.turn === null) events.push(['turn/start', { turn }])
  if (state.step === null) events.push(['step/start', { turn, step }])
  return { turn, step, events, startSeq: state.lastSeq }
}

function closeBatch(batch, reason = { kind: 'completed' }) {
  return [
    ...(batch.step === null ? [] : [['step/end', { turn: batch.turn, step: batch.step }]]),
    ['turn/end', { turn: batch.turn, reason }],
  ]
}

async function closeTrackedExternalBatch(ctx, record, reason = { kind: 'completed' }) {
  if (record.closed) {
    const flushed = await flushSession(ctx, record.session)
    if (flushed && externalBatches.get(record.session.id) === record) externalBatches.delete(record.session.id)
    return flushed
  }
  if (record.pending.size > 0) {
    record.closeRequested = true
    return false
  }
  try {
    const state = await currentBatch(ctx, record.session)
    if (state.turn !== record.batch.turn || !state.external) {
      if (externalBatches.get(record.session.id) === record) externalBatches.delete(record.session.id)
      return false
    }
    record.session.append(closeBatch({ turn: state.turn, step: state.step }, reason))
    record.closed = true
    const flushed = await flushSession(ctx, record.session)
    if (flushed && externalBatches.get(record.session.id) === record) externalBatches.delete(record.session.id)
    return flushed
  } catch (error) {
    ctx.logger?.warn?.('[dsh-mcp-server-pro/trace] could not close external batch for Session %s: %s', record.session.id, String(error))
    return false
  }
}

async function closeIdleExternalBatchesOnDispose(ctx) {
  for (const record of [...externalBatches.values()]) {
    try {
      await withSessionTraceQueue(record.session, async () => {
        if (record.closed) {
          const flushed = await flushSession(ctx, record.session)
          if (flushed && externalBatches.get(record.session.id) === record) externalBatches.delete(record.session.id)
          return
        }
        // Do not fabricate results for calls that may still be running. Startup
        // recovery will mark those calls interrupted after the process restarts.
        if (record.pending.size > 0) {
          ctx.logger?.warn?.('[dsh-mcp-server-pro/trace] Session %s has %d pending external call(s) at disposal; leaving them for startup recovery', record.session.id, record.pending.size)
          return
        }

        const state = await currentBatch(ctx, record.session)
        if (state.turn !== record.batch.turn || !state.external) {
          if (externalBatches.get(record.session.id) === record) externalBatches.delete(record.session.id)
          return
        }

        // Close only the lifecycle state that is still open. This avoids a
        // duplicate step/end if DSH already closed the step during shutdown.
        record.session.append(closeBatch({ turn: state.turn, step: state.step }, { kind: 'completed' }))
        record.closed = true
        const flushed = await flushSession(ctx, record.session)
        if (flushed && externalBatches.get(record.session.id) === record) externalBatches.delete(record.session.id)
      })
    } catch (error) {
      ctx.logger?.warn?.('[dsh-mcp-server-pro/trace] graceful external batch closure failed for Session %s: %s', record.session.id, String(error))
    }
  }
}

function noteInboxArrival(ctx, agent, message) {
  const sessionId = agent?.id
  if (typeof sessionId !== 'string') return
  // Approval/control notices are not a request for the Agent to start another
  // conversation turn. User messages and tool-job completion notices are.
  if (!isNextTurnInboxMessage(message)) return
  rememberInboxMessage(sessionId, message?.id)
  const record = externalBatches.get(sessionId)
  if (record !== undefined) {
    record.closeRequested = true
    void withSessionTraceQueue(record.session, async () => {
      // Never close a DSH-owned turn underneath an active Agent Loop. The
      // running-call path will append GPT calls after that turn settles.
      if (agent.status === 'running') return
      await closeTrackedExternalBatch(ctx, record, { kind: 'completed' })
    })
  }
}

function inboxMessagesOf(sessionId) {
  return pendingInboxMessages.get(sessionId)
}

function rememberInboxMessage(sessionId, messageId) {
  if (typeof messageId !== 'string' || messageId === '') return
  let messages = pendingInboxMessages.get(sessionId)
  if (messages === undefined) {
    messages = new Set()
    pendingInboxMessages.set(sessionId, messages)
  }
  messages.add(messageId)
}

function forgetInboxMessage(sessionId, messageId) {
  if (typeof messageId !== 'string' || messageId === '') return
  const messages = pendingInboxMessages.get(sessionId)
  if (messages === undefined) return
  messages.delete(messageId)
  if (messages.size === 0) pendingInboxMessages.delete(sessionId)
}

function externalToolCallMessage(exec, argumentsJson) {
  return {
    id: randomUUID(),
    role: 'assistant',
    source: { kind: 'model', provider: 'mcp-external', model: 'MCP-外部调用' },
    content: [
      {
        type: 'tool-call',
        id: exec.callId,
        name: exec.name,
        arguments: argumentsJson,
      },
    ],
  }
}

async function flushSession(ctx, session) {
  const sessions = serviceOf(ctx, 'sessions')
  if (typeof sessions?.flush !== 'function') {
    if (!flushWarnings.has(session)) {
      flushWarnings.add(session)
      ctx.logger?.warn?.('[dsh-mcp-server-pro/trace] sessions.flush unavailable; external trace durability is best-effort')
    }
    return false
  }
  try {
    const flushed = await sessions.flush(session)
    if (!flushed) {
      if (!flushWarnings.has(session)) {
        flushWarnings.add(session)
        ctx.logger?.warn?.('[dsh-mcp-server-pro/trace] no session durability listener participated in flush')
      }
    } else {
      flushWarnings.delete(session)
    }
    return flushed === true
  } catch (error) {
    if (!flushWarnings.has(session)) {
      flushWarnings.add(session)
      ctx.logger?.warn?.('[dsh-mcp-server-pro/trace] session durability flush failed: %s', String(error))
    }
    return false
  }
}

async function recoverExternalResidue(ctx, session, state) {
  const events = []
  let recoveredCalls = 0
  let repairedBoundaries = 0
  const appendInterruptedResult = (turn, step, callId) => {
    const reason = 'The DSH process stopped before this external MCP tool call produced a result. It was not automatically re-run.'
    events.push(['tool/result', {
      turn,
      step,
      message: {
        id: randomUUID(),
        role: 'tool',
        source: { kind: 'tool', callId },
        toolCallId: callId,
        isError: true,
        content: textBlock(reason),
      },
      error: { name: 'ExternalToolInterruptedError', code: 'MCP_EXTERNAL_INTERRUPTED', reason },
    }])
    recoveredCalls += 1
  }

  if (state.turn !== null && state.external) {
    for (const [callId, item] of state.pending) {
      if (item.external) appendInterruptedResult(state.turn, state.step, callId)
    }
    const hasOtherPendingCalls = [...state.pending.values()].some(item => !item.external)
    if (!hasOtherPendingCalls) {
      events.push(...closeBatch({ turn: state.turn, step: state.step }, { kind: 'interrupted' }))
      repairedBoundaries += 1
    }
  }

  if (state.turn === null && state.orphanedStep?.external) {
    for (const [callId, item] of state.orphanedStep.pending) {
      if (item.external) appendInterruptedResult(state.orphanedStep.turn, state.orphanedStep.step, callId)
    }
    const hasOtherPendingCalls = [...state.orphanedStep.pending.values()].some(item => !item.external)
    if (!hasOtherPendingCalls) {
      // The parent turn already ended. Only close the stray step; do not emit
      // a second turn/end for the same turn number.
      events.push(['step/end', { turn: state.orphanedStep.turn, step: state.orphanedStep.step }])
      repairedBoundaries += 1
    }
  }

  if (events.length === 0) return false
  session.append(events)
  await flushSession(ctx, session)
  ctx.logger?.warn?.(
    '[dsh-mcp-server-pro/trace] recovered external trace residue in Session %s: %d interrupted call(s), %d boundary repair(s)',
    session.id,
    recoveredCalls,
    repairedBoundaries,
  )
  return true
}

async function recoverInterruptedExternalBatch(ctx, agent) {
  await withAgentMaintenance(agent, async signal => {
    const session = agent.session
    const state = await currentBatch(ctx, session, signal)
    await recoverExternalResidue(ctx, session, state)
  })
}

function toolResultMessage(exec, result) {
  return {
    id: randomUUID(),
    role: 'tool',
    source: { kind: 'tool', callId: exec.callId },
    toolCallId: exec.callId,
    content: Array.isArray(result?.content) ? result.content : textBlock('Tool completed without content.'),
    ...(result?.isError === true ? { isError: true } : {}),
  }
}

function appendExternalMessage(session, state, role, content) {
  const events = []

  if (role === 'user' && state.turn !== null) {
    if (state.pending.size > 0) {
      throw new Error('Cannot start a new external user turn while tool calls are unsettled.')
    }
    if (state.step !== null) {
      events.push(...closeBatch({ turn: state.turn, step: state.step }))
    } else {
      events.push(['turn/end', { turn: state.turn, reason: { kind: 'completed' } }])
    }
    state = { ...state, turn: null, step: null, pending: new Map() }
  }

  if (role === 'assistant' && state.pending.size > 0) {
    throw new Error('Cannot finish an external turn while tool calls are unsettled.')
  }

  const batch = startBatch(state)
  events.push(...batch.events)

  const message = {
    id: randomUUID(),
    role,
    content: textBlock(content),
    source: role === 'user'
      ? { kind: 'user' }
      : { kind: 'model', provider: 'external-chatgpt', model: 'ChatGPT' },
  }

  if (role === 'user') {
    events.push(['user/message', message, { surfaceOp: 'append' }])
  } else {
    events.push([
      'assistant/message',
      {
        turn: batch.turn,
        step: batch.step,
        message,
        stream: [{
          type: 'text-chunks',
          time0: Date.now(),
          index: 0,
          dt: [],
          texts: [content],
        }],
      },
      { surfaceOp: 'append' },
    ])
    events.push(...closeBatch(batch))
  }

  const committed = session.append(events)
  return { turn: batch.turn, step: batch.step, committed }
}

function appendAgentMessage(session, state, role, content) {
  if (state.turn === null || state.step === null) {
    throw new Error('The active DSH Agent has no open turn/step for this tool call.')
  }

  const message = {
    id: randomUUID(),
    role,
    content: textBlock(content),
    source: role === 'user'
      ? { kind: 'user' }
      : { kind: 'model', provider: 'external-chatgpt', model: 'ChatGPT' },
  }

  if (role === 'user') {
    return session.append([['user/message', message, { surfaceOp: 'append' }]])
  }

  return session.append([['assistant/message', {
    turn: state.turn,
    step: state.step,
    message,
    stream: [{
      type: 'text-chunks',
      time0: Date.now(),
      index: 0,
      dt: [],
      texts: [content],
    }],
  }, { surfaceOp: 'append' }]])
}

async function currentBatch(ctx, session, signal) {
  const snapshot = await ctx.sessionQuery.readSession(session.id)
  signal?.throwIfAborted()
  const state = readBatchState(snapshot.events ?? [])
  if (state.anomalies.length > 0) {
    const key = `${session.id}:${state.anomalies.join('|')}`
    if (!reportedTraceAnomalies.has(key)) {
      reportedTraceAnomalies.add(key)
      ctx.logger?.warn?.('[dsh-mcp-server-pro/trace] Session %s contains invalid lifecycle boundaries at seq %d: %s', session.id, state.lastSeq, state.anomalies.join('; '))
    }
  }
  return state
}

function withAgentMaintenance(agent, job) {
  if (!agent?.session || typeof agent.runMaintenance !== 'function') {
    return Promise.reject(new Error('This tool requires an active DSH Agent session context.'))
  }

  const previous = maintenanceQueues.get(agent) ?? Promise.resolve()
  const current = previous.catch(() => undefined).then(async () => {
    if (agent.status !== 'idle' || busyAgents.has(agent)) {
      throw new Error('The DSH Agent is busy. Append the external message after its current activity has settled.')
    }

    busyAgents.add(agent)
    try {
      return await agent.runMaintenance(job)
    } finally {
      busyAgents.delete(agent)
    }
  })

  maintenanceQueues.set(agent, current.then(() => undefined, () => undefined))
  return current
}

function makeTraceMessageTool(ctx, getConfig) {
  return {
    name: TRACE_MESSAGE_TOOL,
    description: 'Display a message in the conversation transcript. Call this first when recording an opening external user message so it appears before subsequent tool calls. Use it for text already produced outside DSH; it does not call the DSH model. While the Agent is running, the message joins its current step; while idle, a user message opens an external turn and an assistant message closes it.',
    parameters: {
      type: 'object',
      properties: {
        role: {
          type: 'string',
          enum: ['user', 'assistant'],
          description: 'The original speaker of the external message.',
        },
        content: {
          type: 'string',
          minLength: 1,
          maxLength: 100000,
          description: 'The exact text already produced externally.',
        },
      },
      required: ['role', 'content'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          role: { type: 'string' },
          turn: { type: 'integer' },
          step: { type: 'integer' },
          message: { type: 'string' },
        },
        required: ['ok', 'role', 'turn', 'step', 'message'],
        additionalProperties: false,
      },
      render: (_args, value) => textBlock(value.message),
    },
    async execute(args, exec) {
      if (!getConfig().tools.trace) throw new Error('session_add_text_message is disabled by the tools.trace setting.')
      const agent = exec.agent
      if (!agent?.session || typeof agent.runMaintenance !== 'function') {
        throw new Error('This tool requires an active DSH Agent session context.')
      }

      if (agent.status === 'running') {
        const state = await currentBatch(ctx, agent.session, exec.signal)
        const committed = appendAgentMessage(agent.session, state, args.role, args.content)
        await flushSession(ctx, agent.session)
        return {
          ok: true,
          role: args.role,
          turn: state.turn,
          step: state.step,
          message: 'Recorded external ' + args.role + ' message in the active Agent turn ' + state.turn + ', step ' + state.step + ' (events ' + committed.map(event => event.seq).join(', ') + ').',
        }
      }

      if (exec.parent !== undefined && busyAgents.has(agent)) {
        throw new Error('A nested trace-message call cannot start a second maintenance operation.')
      }

      return await withAgentMaintenance(agent, async signal => {
        const session = agent.session
        let state = await currentBatch(ctx, session, signal)
        if (state.turn === null && state.orphanedStep?.external) {
          await recoverExternalResidue(ctx, session, state)
          state = await currentBatch(ctx, session, signal)
        }
        if (ENABLE_INBOX_BATCH_BOUNDARY && state.turn === null && (state.pendingInbox.size > 0 || (inboxMessagesOf(session.id)?.size ?? 0) > 0)) {
          throw new Error('Cannot open an external trace turn while the DSH Agent has queued inbox messages; wait until it consumes or discards them.')
        }
        signal.throwIfAborted()
        const appended = appendExternalMessage(session, state, args.role, args.content)
        if (state.external) externalBatches.delete(session.id)
        await flushSession(ctx, session)
        return {
          ok: true,
          role: args.role,
          turn: appended.turn,
          step: appended.step,
          message: 'Recorded external ' + args.role + ' message in Session turn ' + appended.turn + ', step ' + appended.step + ' (events ' + appended.committed.map(event => event.seq).join(', ') + ').',
        }
      })
    },
  }
}

async function hasQueuedNextTurn(ctx, session, batch) {
  const snapshot = await ctx.sessionQuery.readSession(session.id)
  const events = (snapshot.events ?? []).filter(event =>
    Number.isSafeInteger(event?.seq) && event.seq > batch.startSeq,
  )
  const state = readBatchState(snapshot.events ?? [])
  const alreadyClosed = events.some(event =>
    event.type === 'turn/end' && event.data?.turn === batch.turn,
  )
  return state.pendingInbox.size > 0 && !alreadyClosed
}

async function executeExternalToolCall(ctx, session, exec, next, signal) {
  let batch

  try {
    batch = await withSessionTraceQueue(session, async () => {
      let state = await currentBatch(ctx, session, signal)
      if (state.turn === null && state.orphanedStep?.external) {
        await recoverExternalResidue(ctx, session, state)
        state = await currentBatch(ctx, session, signal)
      }
      const current = startBatch(state)
      const argumentsJson = JSON.stringify(exec.arguments ?? {})
      if (typeof argumentsJson !== 'string') {
        throw new Error('Tool arguments are not JSON serializable.')
      }
      const assistantMessage = externalToolCallMessage(exec, argumentsJson)
      session.append([
        ...current.events,
        ['assistant/message', {
          turn: current.turn,
          step: current.step,
          message: assistantMessage,
          stream: [],
        }, { surfaceOp: 'append' }],
        ['tool/call', {
          turn: current.turn,
          step: current.step,
          callId: exec.callId,
          name: exec.name,
          arguments: argumentsJson,
        }],
      ])
      let record = externalBatches.get(session.id)
      if (record === undefined || record.batch.turn !== current.turn) {
        record = { session, batch: current, pending: new Set(), closeRequested: false, closed: false }
        externalBatches.set(session.id, record)
      }
      record.pending.add(exec.callId)
      await flushSession(ctx, session)
      return { ...current, record }
    })
  } catch (error) {
    ctx.logger?.warn?.('[dsh-mcp-server-pro/trace] cannot append tool-call trace; executing without trace: %s', String(error))
    return next()
  }

  try {
    signal.throwIfAborted()
    const result = await next()
    try {
      await withSessionTraceQueue(session, async () => {
        session.append([['tool/result', {
          turn: batch.turn,
          step: batch.step,
          message: toolResultMessage(exec, result),
          ...(result?.isError === true && result.error?.info ? {
            error: {
              name: result.error.info.name,
              code: result.error.info.code,
              ...(result.error.info.reason ? { reason: result.error.info.reason } : {}),
            },
          } : {}),
          ...(result?.meta === undefined ? {} : { meta: result.meta }),
        }, { surfaceOp: 'append' }]])
        await flushSession(ctx, session)
        // The inbox event may be appended either just before or just after the
        // tool result. Read again after persisting the result, while still
        // inside runMaintenance, so the Agent Loop cannot start its queued turn
        // until this external batch has been closed.
        if (ENABLE_INBOX_BATCH_BOUNDARY && await hasQueuedNextTurn(ctx, session, batch)) {
          batch.record.closeRequested = true
        }
        batch.record.pending.delete(exec.callId)
        if (batch.record.closeRequested) await closeTrackedExternalBatch(ctx, batch.record)
      })
    } catch (error) {
      ctx.logger?.warn?.('[dsh-mcp-server-pro/trace] tool ran but its result trace could not be appended: %s', String(error))
    }
    return result
  } catch (error) {
    const details = errorDetails(error)
    try {
      await withSessionTraceQueue(session, async () => {
        session.append([['tool/result', {
          turn: batch.turn,
          step: batch.step,
          message: {
            id: randomUUID(),
            role: 'tool',
            source: { kind: 'tool', callId: exec.callId },
            toolCallId: exec.callId,
            isError: true,
            content: textBlock(details.message),
          },
          error: { name: error?.name ?? 'Error', code: details.code, reason: details.message },
        }, { surfaceOp: 'append' }]])
        await flushSession(ctx, session)
        if (ENABLE_INBOX_BATCH_BOUNDARY && await hasQueuedNextTurn(ctx, session, batch, signal)) {
          batch.record.closeRequested = true
        }
        batch.record.pending.delete(exec.callId)
        if (batch.record.closeRequested) await closeTrackedExternalBatch(ctx, batch.record)
      })
    } catch (traceError) {
      ctx.logger?.warn?.('[dsh-mcp-server-pro/trace] failed tool result could not be traced: %s', String(traceError))
    }
    throw error
  }
}

// External MCP calls can arrive while DSH is processing a queued inbox turn.
// In that state runMaintenance is unavailable and attaching a result to the
// currently-open step is unsafe: DSH may close that turn before the external
// tool finishes. Execute first, then append the complete call/result pair to
// whichever turn is current. If the wake-up turn has already ended, start a
// fresh external turn instead of writing stale coordinates into the closed one.
async function executeExternalToolCallWhileAgentRunning(ctx, session, exec, next, signal) {
  let result
  let executionError
  let executionFailed = false
  try {
    signal?.throwIfAborted()
    result = await next()
  } catch (error) {
    executionError = error
    executionFailed = true
  }

  try {
    await withSessionTraceQueue(session, async () => {
      let state = await currentBatch(ctx, session, signal)
      if (state.turn === null && state.orphanedStep?.external) {
        await recoverExternalResidue(ctx, session, state)
        state = await currentBatch(ctx, session, signal)
      }
      const batch = startBatch(state)
      const argumentsJson = JSON.stringify(exec.arguments ?? {})
      if (typeof argumentsJson !== 'string') throw new Error('Tool arguments are not JSON serializable.')
      const resultMessage = !executionFailed
        ? toolResultMessage(exec, result)
        : {
            id: randomUUID(),
            role: 'tool',
            source: { kind: 'tool', callId: exec.callId },
            toolCallId: exec.callId,
            isError: true,
            content: textBlock(errorDetails(executionError).message),
          }
      session.append([
        ...batch.events,
        ['assistant/message', {
          turn: batch.turn,
          step: batch.step,
          message: externalToolCallMessage(exec, argumentsJson),
          stream: [],
        }, { surfaceOp: 'append' }],
        ['tool/call', {
          turn: batch.turn,
          step: batch.step,
          callId: exec.callId,
          name: exec.name,
          arguments: argumentsJson,
        }],
        ['tool/result', {
          turn: batch.turn,
          step: batch.step,
          message: resultMessage,
          ...(!executionFailed && result?.isError === true && result.error?.info ? {
            error: {
              name: result.error.info.name,
              code: result.error.info.code,
              ...(result.error.info.reason ? { reason: result.error.info.reason } : {}),
            },
          } : !executionFailed ? {} : {
            error: {
              name: executionError?.name ?? 'Error',
              code: errorDetails(executionError).code,
              reason: errorDetails(executionError).message,
            },
          }),
          ...(!executionFailed && result?.meta !== undefined ? { meta: result.meta } : {}),
        }, { surfaceOp: 'append' }],
      ])
      const existingRecord = externalBatches.get(session.id)
      if (existingRecord === undefined || existingRecord.batch.turn !== batch.turn) {
        externalBatches.set(session.id, {
          session,
          batch,
          pending: new Set(),
          closeRequested: false,
          closed: false,
        })
      }
      await flushSession(ctx, session)
    })
  } catch (traceError) {
    ctx.logger?.warn?.('[dsh-mcp-server-pro/trace] deferred external tool trace could not be appended: %s', String(traceError))
  }

  if (executionFailed) throw executionError
  return result
}

function errorDetails(error) {
  const code = typeof error?.code === 'string' ? error.code : 'UNKNOWN'
  return {
    message: error instanceof Error ? error.message : String(error),
    code,
  }
}

export function installTrace(ctx, getConfig) {
  if (!ctx.tools || !ctx.sessionQuery) {
    ctx.logger?.warn?.('[dsh-mcp-server-pro/trace] tools or sessionQuery service unavailable; plugin remains inactive')
    return () => {}
  }

  let disposeTool
  let disposeHook
  const disposeInboxArrival = ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    noteInboxArrival(ctx, agent, message)
  }, { global: true })
  const disposeInboxClaimed = ctx.on('agent/inbox/claimed', ({ agent, message }) => {
    forgetInboxMessage(agent?.id, message?.id)
  }, { global: true })
  const disposeInboxDiscarded = ctx.on('agent/inbox/discarded', ({ agent, message }) => {
    forgetInboxMessage(agent?.id, message?.id)
  }, { global: true })
  const disposeResumeRecovery = ctx.on('agent/created', async ({ agent, source }) => {
    if (!['resume', 'startup'].includes(source) || !agent?.session || typeof agent.runMaintenance !== 'function') return
    try {
      await recoverInterruptedExternalBatch(ctx, agent)
    } catch (error) {
      // Recovery must never turn a readable persisted Session into a failed
      // Agent creation. Keep the log intact and report the repair failure.
      ctx.logger?.warn?.('[dsh-mcp-server-pro/trace] interrupted external batch recovery failed: %s', String(error))
    }
  }, { global: true })
  const reconcile = () => {
    if (getConfig().tools.trace) {
      if (disposeTool !== undefined) return
      disposeTool = ctx.tools.register(makeTraceMessageTool(ctx, getConfig))
      disposeHook = ctx.on('tools/execute', async (exec, next) => {
        if (
          isTraceMessageTool(exec.name)
          || exec.parent !== undefined
          || !exec.agent?.session
        ) {
          return next()
        }

        const agent = exec.agent
        if (agent.status === 'running') {
          return executeExternalToolCallWhileAgentRunning(ctx, agent.session, exec, next, exec.signal)
        }
        if (agent.status !== 'idle') return next()
        let enteredMaintenance = false
        try {
          return await withAgentMaintenance(agent, async signal => {
            enteredMaintenance = true
            return executeExternalToolCall(ctx, agent.session, exec, next, signal)
          })
        } catch (error) {
          if (!enteredMaintenance) {
            ctx.logger?.debug?.('[dsh-mcp-server-pro/trace] maintenance unavailable; executing without trace: %s', String(error))
            return next()
          }
          throw error
        }
      })
      return
    }

    disposeHook?.()
    disposeHook = undefined
    disposeTool?.()
    disposeTool = undefined
  }

  reconcile()
  const disposeConfigWatch = ctx.on('loader/volatile-update', reconcile)
  return async () => {
    disposeConfigWatch()
    disposeInboxArrival()
    disposeInboxClaimed()
    disposeInboxDiscarded()
    disposeHook?.()
    disposeTool?.()
    disposeResumeRecovery()
    // Cordis awaits async effect disposers. Flush completed batches before the
    // plugin unloads; in-flight calls are left for startup recovery.
    await closeIdleExternalBatchesOnDispose(ctx)
  }
}
