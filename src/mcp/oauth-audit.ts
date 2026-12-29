import { appendFileSync, lstatSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { dirname } from 'node:path'

import type { OAuthAuditEvent } from './oauth.js'

const MAX_AUDIT_BYTES = 10 * 1024 * 1024
const AUDIT_FIELDS = [
  'event', 'timestamp', 'requestId', 'grantType', 'outcome', 'reason', 'clientId',
  'grantFingerprint', 'resource', 'presentedRefreshFingerprint', 'issuedAccessFingerprint',
  'issuedRefreshFingerprint', 'accessExpiresAt', 'refreshExpiresAt', 'remoteAddress', 'userAgent',
] as const satisfies readonly (keyof OAuthAuditEvent)[]

/** Append one allow-listed, secret-free OAuth event to a durable JSONL file. */
export function createOAuthAuditWriter(
  filePath: string,
  onError: (error: unknown) => void,
): (event: OAuthAuditEvent) => void {
  return (event) => {
    try {
      mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
      let metadata: ReturnType<typeof lstatSync> | undefined
      try { metadata = lstatSync(filePath) } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      if (metadata !== undefined) {
        if (!metadata.isFile() || metadata.isSymbolicLink()) {
          throw new Error('OAuth audit path is not a regular file')
        }
        if (metadata.size >= MAX_AUDIT_BYTES) {
          const previous = `${filePath}.1`
          let previousMetadata: ReturnType<typeof lstatSync> | undefined
          try { previousMetadata = lstatSync(previous) } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
          }
          if (previousMetadata !== undefined) {
            if (!previousMetadata.isFile() || previousMetadata.isSymbolicLink()) {
              throw new Error('OAuth audit rotation path is not a regular file')
            }
            rmSync(previous)
          }
          renameSync(filePath, previous)
        }
      }

      const safe: Record<string, string> = {}
      for (const key of AUDIT_FIELDS) {
        const value = event[key]
        if (typeof value === 'string') safe[key] = value.slice(0, key === 'userAgent' ? 160 : 2_048)
      }
      appendFileSync(filePath, `${JSON.stringify(safe)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'a' })
    } catch (error) {
      try { onError(error) } catch { /* diagnostics must not affect OAuth */ }
    }
  }
}
