import { createHash } from 'node:crypto'
import { readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { sanitizeAttemptUsage } from './usage.mjs'

export function usageDir(stateDir) {
  return join(stateDir, 'usage')
}

export function usageCheckpoint(stateDir, runId, nodeId, attempt) {
  const key = createHash('sha256')
    .update(`${runId}\0${nodeId}\0${attempt}`)
    .digest('hex')
    .slice(0, 32)
  return join(usageDir(stateDir), `${key}.json`)
}

export function claimUsageCheckpoint(stateDir, runId, nodeId, attempt) {
  const file = usageCheckpoint(stateDir, runId, nodeId, attempt)
  let raw
  try {
    raw = readFileSync(file, 'utf8')
  } catch {
    return undefined
  }
  try {
    unlinkSync(file)
  } catch {}
  try {
    return sanitizeAttemptUsage(JSON.parse(raw))
  } catch {
    return undefined
  }
}
