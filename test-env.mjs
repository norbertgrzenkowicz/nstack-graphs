import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

for (const name of Object.keys(process.env))
  if (name.startsWith('NSTACK_')) delete process.env[name]

const scratch = mkdtempSync(join(tmpdir(), 'nstack-test-'))
writeFileSync(join(scratch, 'package.json'), '{"type":"commonjs"}\n')
process.env.TMPDIR = scratch
process.once('exit', () => {
  try {
    rmSync(scratch, { recursive: true, force: true })
  } catch {}
})
