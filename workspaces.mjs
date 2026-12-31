import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  rmSync,
  unlinkSync,
} from 'node:fs'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { macProfile, verifyCaptures } from './mac-verify.mjs'

const key = (...parts) =>
  createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24)
const mkdir = (path) => mkdirSync(path, { recursive: true, mode: 0o700 })
const retention = { passed: 0, failed: 48, cancelled: 168, abandoned: 168 }

function git(cwd, args, index) {
  const env = { ...process.env }
  for (const name of Object.keys(env)) if (name.startsWith('GIT_')) delete env[name]
  if (index) env.GIT_INDEX_FILE = index
  return execFileSync(
    'git',
    [
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'user.name=nstack-graphs',
      '-c',
      'user.email=nstack-graphs@localhost',
      '-c',
      'commit.gpgSign=false',
      ...args,
    ],
    { cwd, env, encoding: 'utf8', stdio: 'pipe', maxBuffer: 32 * 1024 * 1024 },
  )
}

const rev = (cwd, ...args) => git(cwd, ['rev-parse', ...args]).trimEnd()

function projects() {
  const config = JSON.parse(process.env.NSTACK_PROJECTS ?? '{}')
  if (!config || typeof config !== 'object' || Array.isArray(config))
    throw Error('Expected NSTACK_PROJECTS to map names to absolute Git roots')
  const roots = new Map()
  for (const [name, path] of Object.entries(config)) {
    if (!name.trim() || typeof path !== 'string' || !isAbsolute(path))
      throw Error('NSTACK_PROJECTS requires names and absolute Git roots')
    const root = realpathSync(path)
    if (rev(root, '--show-toplevel') !== root) throw Error(`Not a Git root: ${name}`)
    roots.set(name, root)
  }
  return roots
}

function combine(root, base, tips) {
  let head = base
  for (const tip of tips) {
    const ancestor = git(root, ['merge-base', head, tip]).trim()
    if (ancestor === tip) continue
    if (ancestor === head) {
      head = tip
      continue
    }
    let tree
    try {
      tree = git(root, ['merge-tree', '--write-tree', head, tip]).trim()
    } catch (error) {
      throw Error(`Cannot combine dependencies: ${error.stdout || error.message}`)
    }
    head = git(root, [
      'commit-tree',
      tree,
      '-p',
      head,
      '-p',
      tip,
      '-m',
      'Combine workflow inputs',
    ]).trim()
  }
  return head
}

function inspect(cwd, record) {
  if (
    record.cwd !== cwd ||
    !/^nstack\/[a-f0-9]{24}$/.test(record.branch) ||
    realpathSync(cwd) !== cwd ||
    rev(cwd, '--show-toplevel') !== cwd ||
    rev(cwd, '--absolute-git-dir') !== record.gitDir ||
    git(cwd, ['symbolic-ref', 'HEAD']).trim() !== `refs/heads/${record.branch}`
  )
    throw Error('Workspace identity changed')
  git(cwd, ['merge-base', '--is-ancestor', record.tip ?? record.start, 'HEAD'])
}

function capture(cwd, start, file) {
  const index = `${file}.${randomUUID()}.index`
  try {
    git(cwd, ['read-tree', 'HEAD'], index)
    git(cwd, ['add', '-A'], index)
    return git(
      cwd,
      ['diff', '--cached', '--binary', '--no-ext-diff', '--no-textconv', start],
      index,
    )
  } finally {
    if (existsSync(index)) unlinkSync(index)
  }
}

function restoreBuildAccess(dir) {
  const fd = openSync(dir, constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    const { mode } = fstatSync(fd)
    if ((mode & 0o700) !== 0o700) fchmodSync(fd, mode | 0o700)
  } finally {
    closeSync(fd)
  }
  for (const entry of readdirSync(dir, { withFileTypes: true }))
    if (entry.isDirectory()) restoreBuildAccess(join(dir, entry.name))
}

function removeBuild(dir) {
  const options = { recursive: true, force: true }
  try {
    rmSync(dir, options)
  } catch (error) {
    if (error.code !== 'EACCES') throw error
    restoreBuildAccess(dir)
    rmSync(dir, options)
  }
}

export function createWorkspaces(dir, db) {
  const roots = projects()
  const scratch = process.env.NSTACK_WORKSPACE_ROOT
  if (scratch && !isAbsolute(scratch)) throw Error('NSTACK_WORKSPACE_ROOT must be absolute')
  mkdir(dir)
  db ??= new DatabaseSync(join(dir, 'runs.sqlite'))
  db.exec(`CREATE TABLE IF NOT EXISTS workspaces (
    runId TEXT, name TEXT, data TEXT NOT NULL, PRIMARY KEY(runId,name))`)
  const load = db.prepare('SELECT data FROM workspaces WHERE runId=? AND name=?')
  const insert = db.prepare('INSERT INTO workspaces VALUES (?,?,?)')
  const update = db.prepare('UPDATE workspaces SET data=? WHERE runId=? AND name=?')
  const attempts = db.prepare("SELECT name,data FROM workspaces WHERE runId=? AND name!='project'")
  const folder = resolve(dir, 'workspaces')
  function read(run, name) {
    const row = load.get(run.id, name)
    if (row) return JSON.parse(row.data)
  }

  function savedBranch(run, nodeId, attempt) {
    return read(run, key(run.id, nodeId, attempt))?.branch
  }

  function project(run) {
    const saved = read(run, 'project')
    const root = saved?.discovered ? saved.root : roots.get(run.project)
    if (!root) throw Error(`Unknown project: ${run.project}`)
    if (saved?.root !== root || saved.name !== run.project || realpathSync(root) !== root)
      throw Error('Project configuration changed')
    return saved
  }

  function describe(name, source) {
    if (!name) return
    const root = source ? realpathSync(source) : roots.get(name)
    if (!root) throw Error(`Unknown project: ${name}`)
    let base
    try {
      if (rev(root, '--is-bare-repository') !== 'true' && rev(root, '--show-toplevel') !== root)
        throw Error('Invalid project root')
      base = rev(root, '--verify', 'HEAD^{commit}')
    } catch {
      throw Error('Select a Git project with at least one commit or a plain folder.')
    }
    const ref = rev(root, '--symbolic-full-name', 'HEAD')
    const target = ref.startsWith('refs/heads/') ? ref : base
    const parent = resolve(dir)
    if (parent === root || parent.startsWith(root + sep))
      throw Error('Store workspaces outside the project')
    return { root, name, base, target, discovered: Boolean(source) }
  }

  function init(run, source, snapshot) {
    if (!run.project) return
    if (read(run, 'project')) return project(run)
    snapshot ??= describe(run.project, source)
    mkdir(folder)
    const path = realpathSync(folder)
    if (path === snapshot.root || path.startsWith(snapshot.root + sep))
      throw Error('Store workspaces outside the project')
    insert.run(run.id, 'project', JSON.stringify(snapshot))
  }

  function dependencies(run, node, profile, proofs) {
    const ids = new Set([node.id])
    const tips = new Set()
    for (const id of ids) {
      if (id !== node.id) {
        const record = read(run, key(run.id, id, run.steps[id].attempts))
        if (!record && profile && Object.hasOwn(profile.steps, id))
          throw Error(`Missing verified MacBook proof for ${id}`)
        if (record) {
          const { tip } = record
          if (!tip) throw Error(`No successful workspace snapshot for ${id}`)
          if (profile && Object.hasOwn(profile.steps, id)) {
            const step = profile.steps[id]
            const tree = rev(project(run).root, `${tip}^{tree}`)
            if (!record.proof || !step.trees.includes(tree))
              throw Error(`Missing verified MacBook proof for ${id}`)
            checkProof(record.proof, tree, step.required)
            proofs.push({ id, path: record.proof })
          }
          tips.add(tip)
          if (!profile) continue
        }
      }
      for (const { source, target, loop } of run.graph.edges)
        if (!loop && target === id) ids.add(source)
    }
    return tips
  }

  function checkProof(path, tree, required) {
    const file = join(path, 'manifest.json')
    if (!existsSync(file)) throw Error('Missing MacBook proof manifest')
    const manifest = JSON.parse(readFileSync(file, 'utf8'))
    if (manifest.tree !== tree) throw Error('MacBook proof does not match the snapshot')
    verifyCaptures(
      manifest.files.filter((file) => existsSync(join(path, file))),
      required,
    )
  }

  function prepare(run, { node, attempt, correction }) {
    const readOnly = node.kind !== 'agent'
    if (!run.project) {
      if (!scratch) return {}
      if (!/^[\w-]+$/.test(run.id)) throw Error('Invalid run workspace')
      const cwd = join(scratch, run.id)
      mkdir(cwd)
      if (realpathSync(cwd) !== join(realpathSync(scratch), run.id))
        throw Error('Invalid scratch path')
      return { cwd, readOnly }
    }
    const snapshot = project(run)
    const { root, base } = snapshot
    const profile = macProfile(run, snapshot)
    const step =
      profile && Object.hasOwn(profile.steps, node.id) ? profile.steps[node.id] : undefined
    if (step && (!node.harness || node.kind !== 'agent'))
      throw Error('MacBook capture steps require a bundled agent')
    const proofs = []
    const tips = dependencies(run, node, profile, proofs)
    if (step?.resumeAttempt) {
      const prior = read(run, key(run.id, node.id, step.resumeAttempt))
      if (
        !profile.runId ||
        !prior?.tip ||
        attempt <= step.resumeAttempt ||
        !step.trees.includes(rev(root, `${prior.tip}^{tree}`))
      )
        throw Error('MacBook resume requires a verified previous attempt in this run')
      tips.add(prior.tip)
    }
    if (!readOnly && correction && attempt > 1) {
      for (let prev = attempt - 1; prev >= 1; prev--) {
        const previous = read(run, key(run.id, node.id, prev))?.tip
        if (previous) {
          tips.add(previous)
          break
        }
      }
    }
    const start = combine(root, base, tips)
    const name = key(run.id, node.id, attempt)
    const cwd = join(realpathSync(folder), name)
    const branch = `nstack/${name}`
    const testCwd = node.kind === 'test' && node.harness ? `${cwd}-test` : undefined
    if (read(run, name) || existsSync(cwd) || (testCwd && existsSync(testCwd)))
      throw Error('Workspace already exists')
    git(root, ['worktree', 'add', '--no-track', '-b', branch, cwd, start])
    const gitDir = rev(cwd, '--absolute-git-dir')
    let mac
    if (profile && (step || proofs.length)) {
      const folder = join(realpathSync(dir), 'proof')
      mkdir(folder)
      mac = { proofs }
      if (step) Object.assign(mac, { profile, step, dest: join(folder, name) })
    }
    insert.run(
      run.id,
      name,
      JSON.stringify({
        cwd,
        branch,
        gitDir,
        start,
        testCwd,
        proof: mac?.dest,
        required: step?.required,
      }),
    )
    if (testCwd) git(root, ['clone', '--shared', '--no-tags', '--single-branch', '--', cwd, testCwd])
    return { cwd, readOnly, testCwd, ...(mac ? { mac } : {}) }
  }

  function discardBuild(run, name, record, verify = false) {
    const { cwd, testCwd, start } = record
    if (!testCwd) return
    if (testCwd !== `${cwd}-test`) throw Error('Invalid test checkout')
    try {
      if (verify && git(cwd, [`--work-tree=${testCwd}`, 'diff', '--name-only', start, '--']))
        throw Error('Test worker changed tracked files')
    } finally {
      removeBuild(testCwd)
      delete record.testCwd
      update.run(JSON.stringify(record), run.id, name)
    }
  }

  function finish(run, { node, attempt }, success) {
    if (!run.project) return {}
    project(run)
    const name = key(run.id, node.id, attempt)
    const record = read(run, name)
    const { cwd, branch, start } = record
    inspect(join(realpathSync(folder), name), record)
    discardBuild(run, name, record, success)
    if (!success) return { diff: capture(cwd, start, join(dir, name)), branch }
    if (node.kind === 'agent') {
      git(cwd, ['add', '-A'])
      if (git(cwd, ['diff', '--cached', '--name-only']))
        git(cwd, ['commit', '-m', `Workflow snapshot ${branch}`])
    } else if (git(cwd, ['status', '--porcelain']) || rev(cwd, 'HEAD') !== start) {
      throw Error('Read-only worker changed its workspace')
    }
    record.tip = rev(cwd, 'HEAD')
    if (record.proof) checkProof(record.proof, rev(cwd, 'HEAD^{tree}'), record.required)
    const diff = git(cwd, ['diff', '--binary', '--no-ext-diff', '--no-textconv', start, record.tip])
    update.run(JSON.stringify(record), run.id, name)
    return { diff, branch }
  }

  function clean(run) {
    const hours = retention[run.status]
    if (!(Date.now() - Date.parse(run.updatedAt) >= hours * 3600000)) return
    if (!run.project) {
      if (scratch && /^[\w-]+$/.test(run.id)) {
        try {
          rmdirSync(join(scratch, run.id))
        } catch (error) {
          if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error
        }
      }
      return
    }
    const { root, target } = project(run)
    for (const { name, data } of attempts.all(run.id)) {
      if (!/^[a-f0-9]{24}$/.test(name)) continue
      const cwd = join(realpathSync(folder), name)
      if (!existsSync(cwd)) continue
      try {
        const record = JSON.parse(data)
        inspect(cwd, record)
        discardBuild(run, name, record)
        if (git(cwd, ['status', '--porcelain', '--ignored', '--untracked-files=all'])) continue
        git(root, ['merge-base', '--is-ancestor', rev(cwd, 'HEAD'), target])
        git(root, ['worktree', 'remove', cwd])
        git(root, ['branch', '-d', record.branch])
      } catch {
        // Git refuses removal of locked, moved, dirty or unmerged worktrees.
      }
    }
  }

  function snapshot(run, nodeId, attempt) {
    const record = read(run, key(run.id, nodeId, attempt))
    if (!record) throw Error('No workspace for this attempt')
    const { branch, start, tip } = record
    return { base: read(run, 'project').base, branch, start, tip: tip ?? null }
  }

  return { list: () => [...roots.keys()], describe, init, prepare, finish, clean, snapshot, savedBranch }
}

export function projectContext({ root, base, name }) {
  const files = git(root, ['ls-tree', '--name-only', '-z', base]).split('\0')
  const tags = [name.split('/').at(-1)]
  if (files.includes('Package.swift') || files.some((file) => file.endsWith('.xcodeproj')))
    tags.push('Swift')
  if (files.includes('tsconfig.json')) tags.push('TypeScript')
  return tags.join(' ')
}

export function projectSkills({ root, base }) {
  const dirs = [
    '.agents/skills',
    '.claude/skills',
    '.opencode/skills',
    '.codex/skills',
    '.gemini/skills',
    'skills',
  ]
  const files = git(root, ['ls-tree', '-r', '-l', '-z', base, '--', ...dirs]).split('\0')
  const skills = new Map()
  for (const file of files) {
    const match = file.match(
      /^100[67]\d\d blob ([a-f0-9]+)\s+(\d+)\t(?:\.[\w-]+\/)?skills\/(verify-[\w-]+)\/SKILL\.md$/,
    )
    if (!match || Number(match[2]) > 98304 || skills.has(match[3])) continue
    skills.set(match[3], () => git(root, ['cat-file', 'blob', match[1]]))
  }
  return skills
}
