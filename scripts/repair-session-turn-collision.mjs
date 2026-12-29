#!/usr/bin/env node

/**
 * Repair the specific DSH history corruption caused by an external MCP trace
 * opening a second turn while its synthetic turn is still open.
 *
 * Safe by default: without --apply this only analyses and prints the proposed
 * repair. Applying creates a byte-for-byte backup before replacing the file.
 * The repair is deliberately conservative: it refuses collisions with pending
 * tool calls, missing duplicate step boundaries, non-contiguous sequence ids,
 * active session locks, or any structure it cannot prove safe to normalize.
 */

import { copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { basename, dirname, resolve } from 'node:path'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'

function fail(message) {
  throw new Error(message)
}

function cloneEvent(event) {
  return { ...event, data: event.data && typeof event.data === 'object' ? { ...event.data } : event.data }
}

function findCollision(events) {
  let turn = null
  let step = null
  let lastTurn = 0
  const pending = new Set()

  for (let i = 0; i < events.length; i += 1) {
    const event = events[i]
    const data = event.data ?? {}

    if (event.type === 'turn/start') {
      if (turn !== null) {
        if (data.turn !== turn) fail(`nested turn/start changes turn ${turn} to ${String(data.turn)} at seq ${event.seq}; refusing automatic repair`)
        if (pending.size > 0) fail(`turn ${turn} has ${pending.size} unsettled tool call(s) at duplicate turn/start seq ${event.seq}; refusing automatic repair`)
        if (step === null) fail(`turn ${turn} has no open step at duplicate turn/start seq ${event.seq}; refusing automatic repair`)

        let duplicateStepIndex = -1
        for (let j = i + 1; j < events.length; j += 1) {
          const candidate = events[j]
          const candidateData = candidate.data ?? {}
          if (candidate.type === 'turn/end' || (candidate.type === 'step/end' && candidateData.turn === turn)) break
          if (candidate.type === 'step/start' && candidateData.turn === turn && candidateData.step === step) {
            duplicateStepIndex = j
            break
          }
        }
        if (duplicateStepIndex < 0) fail(`duplicate turn/start at seq ${event.seq} has no matching duplicate step/start for turn ${turn}, step ${step}`)
        return { turn, step, turnStartIndex: i, stepStartIndex: duplicateStepIndex, oldSeq: event.seq, newTurn: lastTurn + 1 }
      }
      if (!Number.isSafeInteger(data.turn) || data.turn !== lastTurn + 1) {
        fail(`turn/start at seq ${event.seq} opens ${String(data.turn)}; expected ${lastTurn + 1}`)
      }
      turn = data.turn
      lastTurn = data.turn
      step = null
      pending.clear()
      continue
    }

    if (event.type === 'step/start' && turn === data.turn) {
      if (step !== null) fail(`turn ${turn} opens step ${String(data.step)} before step ${step} ended at seq ${event.seq}`)
      step = data.step
    } else if (event.type === 'tool/call' && turn === data.turn) {
      pending.add(data.callId)
    } else if (event.type === 'tool/result' && turn === data.turn) {
      pending.delete(data.message?.toolCallId)
    } else if (event.type === 'step/end' && turn === data.turn && step === data.step) {
      step = null
    } else if (event.type === 'turn/end' && turn === data.turn) {
      if (step !== null) fail(`turn ${turn} ends while step ${step} is still open at seq ${event.seq}`)
      if (pending.size > 0) fail(`turn ${turn} ends with ${pending.size} unsettled tool call(s) at seq ${event.seq}`)
      turn = null
      step = null
    }
  }
  return null
}

function validate(events) {
  if (events.length === 0) fail('session log is empty')
  let expectedSeq = events.find((event) => Number.isSafeInteger(event.seq))?.seq
  if (!Number.isSafeInteger(expectedSeq)) fail('session log has no sequenced events')
  let turn = null
  let step = null
  let lastTurn = 0
  const pending = new Set()

  for (const event of events) {
    if (!Number.isSafeInteger(event.seq)) continue // The v4 session header has no event sequence.
    if (event.seq !== expectedSeq) {
      fail(`non-contiguous event sequence: expected ${expectedSeq}, got ${String(event.seq)}`)
    }
    expectedSeq += 1
    const data = event.data ?? {}
    if (event.type === 'turn/start') {
      if (turn !== null) fail(`turn ${turn} remains open before turn/start ${String(data.turn)} at seq ${event.seq}`)
      if (data.turn !== lastTurn + 1) fail(`turn/start at seq ${event.seq} opens ${String(data.turn)}; expected ${lastTurn + 1}`)
      turn = data.turn
      lastTurn = data.turn
      step = null
      pending.clear()
    } else if (event.type === 'step/start' && turn === data.turn) {
      if (step !== null) fail(`step ${step} remains open before step/start at seq ${event.seq}`)
      step = data.step
    } else if (event.type === 'tool/call' && turn === data.turn) {
      pending.add(data.callId)
    } else if (event.type === 'tool/result' && turn === data.turn) {
      pending.delete(data.message?.toolCallId)
    } else if (event.type === 'step/end' && turn === data.turn && step === data.step) {
      step = null
    } else if (event.type === 'turn/end' && turn === data.turn) {
      if (step !== null) fail(`turn ${turn} ends while step ${step} remains open at seq ${event.seq}`)
      if (pending.size > 0) fail(`turn ${turn} ends with ${pending.size} unsettled tool call(s)`)
      turn = null
      step = null
    }
  }
  if (turn !== null) fail(`session ends with turn ${turn} still open`)
  if (step !== null) fail(`session ends with step ${step} still open`)
}

function repair(events) {
  let output = events.map(cloneEvent)
  const repairs = []

  for (;;) {
    const collision = findCollision(output)
    if (collision === null) break

    const { turn, step, turnStartIndex, oldSeq, newTurn } = collision
    const inserted = [
      { type: 'step/end', seq: oldSeq, time: output[turnStartIndex].time, data: { turn, step } },
      { type: 'turn/end', seq: oldSeq + 1, time: output[turnStartIndex].time, data: { turn, reason: { kind: 'completed' } } },
    ]
    const next = []
    for (let i = 0; i < output.length; i += 1) {
      const event = output[i]
      if (i === turnStartIndex) {
        next.push(...inserted)
      }
      const updated = cloneEvent(event)
      if (i >= turnStartIndex && updated.data && Number.isSafeInteger(updated.data.turn) && updated.data.turn >= turn) {
        updated.data.turn += 1
      }
      if (updated.data && Array.isArray(updated.data.messageSeqs)) {
        updated.data.messageSeqs = updated.data.messageSeqs.map((seq) => {
          if (!Number.isSafeInteger(seq)) return seq
          return seq >= oldSeq ? seq + 2 : seq
        })
      }
      next.push(updated)
    }

    let nextSeq = events.find((event) => Number.isSafeInteger(event.seq))?.seq ?? 0
    for (const event of next) {
      if (Number.isSafeInteger(event.seq)) event.seq = nextSeq++
    }
    output = next
    repairs.push({ previousTurn: turn, repairedTurn: newTurn, previousStep: step, removedBoundaryEvents: 0, insertedBoundaryEvents: 2 })
  }

  validate(output)
  return { events: output, repairs }
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function main() {
  const args = process.argv.slice(2)
  const apply = args.includes('--apply')
  const fileArg = args.find((arg) => !arg.startsWith('--'))
  if (!fileArg) fail('usage: node scripts/repair-session-turn-collision.mjs <session.v4.jsonl.zstd> [--apply]')

  const file = resolve(fileArg)
  if (basename(file) !== 'session.v4.jsonl.zstd') fail('refusing a file whose name is not session.v4.jsonl.zstd')
  if (!existsSync(file)) fail(`session log does not exist: ${file}`)
  if (existsSync(resolve(dirname(file), 'session.lock'))) fail('session.lock exists; close the DSH session before attempting repair')

  const originalBytes = readFileSync(file)
  const raw = zstdDecompressSync(originalBytes).toString('utf8')
  const lines = raw.split(/\r?\n/).filter(Boolean)
  const events = lines.map((line, index) => {
    try { return JSON.parse(line) } catch (error) { fail(`invalid JSON at line ${index + 1}: ${String(error)}`) }
  })
  const sequenced = events.filter((event) => Number.isSafeInteger(event.seq))
  if (sequenced.length === 0 || sequenced.some((event, index) => index > 0 && event.seq !== sequenced[index - 1].seq + 1)) {
    fail('the source log already has missing or non-contiguous event sequence numbers; refusing automatic repair')
  }

  const result = repair(events)
  if (result.repairs.length === 0) {
    console.log(JSON.stringify({ file, status: 'no-repair-needed', eventCount: events.length, sha256: sha256(originalBytes) }, null, 2))
    return
  }

  const repairedRaw = result.events.map((event) => JSON.stringify(event)).join('\n') + '\n'
  const repairedBytes = zstdCompressSync(Buffer.from(repairedRaw, 'utf8'), { level: 3 })
  // Verify the exact compressed bytes that would be written, not only the in-memory events.
  const roundTrip = zstdDecompressSync(repairedBytes).toString('utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line))
  validate(roundTrip)

  const report = {
    file,
    status: apply ? 'applied' : 'dry-run',
    eventCountBefore: events.length,
    eventCountAfter: result.events.length,
    repairs: result.repairs,
    sha256Before: sha256(originalBytes),
    sha256After: sha256(repairedBytes),
  }

  if (apply) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const backup = `${file}.bak-${stamp}`
    const temporary = `${file}.repair-tmp`
    copyFileSync(file, backup)
    try {
      writeFileSync(temporary, repairedBytes, { flag: 'wx' })
      renameSync(temporary, file)
    } catch (error) {
      if (existsSync(temporary)) {
        try { renameSync(temporary, `${temporary}.failed`) } catch {}
      }
      throw error
    }
    report.backup = backup
  }

  console.log(JSON.stringify(report, null, 2))
}

try {
  main()
} catch (error) {
  console.error(`[repair-session-turn-collision] ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
}
