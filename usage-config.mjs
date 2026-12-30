import { readFileSync } from 'node:fs'
import { validateUsageConfig } from './usage.mjs'

export function loadUsageConfig(env = process.env) {
  const path = env.NSTACK_USAGE_CONFIG?.trim()
  if (!path) return { config: { rates: {}, plans: {} }, warning: undefined }
  try {
    return { config: validateUsageConfig(JSON.parse(readFileSync(path, 'utf8'))) }
  } catch (error) {
    return {
      config: { rates: {}, plans: {} },
      warning: `Usage configuration ignored: ${error.message}`,
    }
  }
}
