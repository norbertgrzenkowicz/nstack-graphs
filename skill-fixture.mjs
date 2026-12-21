import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export function installSkills(dir) {
  const root = join(dir, 'skills')
  process.env.NSTACK_SKILLS_DIR = root
  for (const id of ['norb-mode', 'layout', 'audit', 'swift']) {
    mkdirSync(join(root, id), { recursive: true })
    writeFileSync(
      join(root, id, 'SKILL.md'),
      `---\nname: ${id}\ndescription: Help with ${id}\n---\nPrivate ${id} instructions`,
    )
  }
  const norb = join(root, 'norb-mode')
  writeFileSync(
    join(norb, 'graph-routes.json'),
    JSON.stringify([
      { match: ['screen'], playbook: 'design-ui', agent: ['layout'], review: ['audit'] },
      { match: ['implement'], when: ['ios'], agent: ['swift'] },
    ]),
  )
  mkdirSync(join(norb, 'playbooks'))
  mkdirSync(join(norb, 'references'))
  writeFileSync(join(norb, 'playbooks/design-ui.md'), '### Design workflow')
  writeFileSync(join(norb, 'references/precedence.md'), 'Private precedence rules')
  return root
}
