import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'

const temporaryDirectories: string[] = []

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-session-repair-'))
  temporaryDirectories.push(directory)
  const file = join(directory, 'session.v4.jsonl.zstd')
  const events = [
    { type: 'session', version: 4, id: 'session-repair-test', createdAt: 1, isSeeded: false },
    { type: 'permission/preset', seq: 0, time: 1, data: { preset: 'workspace-write' } },
    { type: 'turn/start', seq: 1, time: 2, data: { turn: 1 } },
    { type: 'step/start', seq: 2, time: 3, data: { turn: 1, step: 1 } },
    { type: 'assistant/message', seq: 3, time: 4, data: { turn: 1, step: 1, message: { role: 'assistant' } } },
    { type: 'turn/start', seq: 4, time: 5, data: { turn: 1 } },
    { type: 'step/start', seq: 5, time: 6, data: { turn: 1, step: 1 } },
    { type: 'assistant/message', seq: 6, time: 7, data: { turn: 1, step: 1, message: { role: 'assistant' } } },
    { type: 'step/end', seq: 7, time: 8, data: { turn: 1, step: 1 } },
    { type: 'turn/end', seq: 8, time: 9, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'session/title', seq: 9, time: 10, data: { title: 'fixture', messageSeqs: [6] } },
  ]
  const original = zstdCompressSync(Buffer.from(events.map((event) => JSON.stringify(event)).join('\n') + '\n'))
  writeFileSync(file, original)
  return { directory, file, events, original }
}

describe('repair-session-turn-collision', () => {
  it('previews and repairs a duplicate turn boundary without losing the next turn', () => {
    const { file, events, original } = fixture()
    const script = resolve('scripts/repair-session-turn-collision.mjs')
    const preview = execFileSync(process.execPath, [script, file], { encoding: 'utf8' })
    expect(JSON.parse(preview)).toMatchObject({ status: 'dry-run', eventCountBefore: 11, eventCountAfter: 13 })

    const applied = execFileSync(process.execPath, [script, file, '--apply'], { encoding: 'utf8' })
    const report = JSON.parse(applied)
    expect(report.status).toBe('applied')
    expect(readFileSync(report.backup)).toEqual(original)

    const repaired = zstdDecompressSync(readFileSync(file)).toString('utf8').trim().split('\n').map((line) => JSON.parse(line))
    expect(repaired.filter((event) => event.type === 'turn/start').map((event) => event.data.turn)).toEqual([1, 2])
    expect(repaired.filter((event) => event.type === 'turn/end').map((event) => event.data.turn)).toEqual([1, 2])
    expect(repaired.find((event) => event.type === 'session/title')?.data.messageSeqs).toEqual([8])
    expect(repaired.length).toBe(events.length + 2)
  })

  it('refuses to repair when an external tool call is still pending', () => {
    const { file } = fixture()
    const raw = zstdDecompressSync(readFileSync(file)).toString('utf8')
    const events = raw.trim().split('\n').map((line) => JSON.parse(line))
    events.splice(4, 0, { type: 'tool/call', seq: 4, time: 5, data: { turn: 1, step: 1, callId: 'pending', name: 'read', arguments: '{}' } })
    for (let i = 4; i < events.length; i += 1) events[i].seq = i - 1
    writeFileSync(file, zstdCompressSync(Buffer.from(events.map((event) => JSON.stringify(event)).join('\n') + '\n')))
    const script = resolve('scripts/repair-session-turn-collision.mjs')
    expect(() => execFileSync(process.execPath, [script, file], { encoding: 'utf8', stdio: 'pipe' })).toThrow(/unsettled tool call/)
  })
})
