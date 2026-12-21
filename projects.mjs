import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const ssh = ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=4']
const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`
const scan = `import json, pathlib
home=pathlib.Path.home()
found=[]
seen=set()
def visit(path, root):
    if not path.is_dir() or path.name=='.git': return
    git=(path/'.git').exists()
    if path.is_symlink() and not git: return
    if path.name.startswith('.') and not git: return
    name=str(path.relative_to(root))
    if any(ord(c)<32 for c in name) or len(name)>220: return
    found.append(dict(root=root.name,name=name,path=str(path.resolve()),git=git))
    if not git and path.parent==root:
        for marker in path.glob('*/.git'):
            if not marker.parent.is_symlink(): visit(marker.parent,root)
for spelling in ['Projects','projects']:
    root=home/spelling
    if not root.is_dir(): continue
    stat=root.stat()
    identity=(stat.st_dev,stat.st_ino)
    if identity in seen: continue
    seen.add(identity)
    for path in root.iterdir(): visit(path,root)
print(json.dumps(found))`

async function discover(machine, host) {
  const [bin, ...args] = host
    ? ['ssh', ...ssh, host, `python3 -c ${quote(scan)}`]
    : ['python3', '-c', scan]
  const { stdout } = await exec(bin, args, { timeout: 6500 })
  return JSON.parse(stdout)
    .map(({ root, name, path, git }) => {
      const group = `${machine} · ~/${root}`
      return { id: `${machine}:~/${root}/${name}`, group, name, path, git, host }
    })
    .sort((a, b) => a.id.localeCompare(b.id))
}

async function materialize(dir, item) {
  if (!item.host) {
    const state = await realpath(dir)
    if (
      item.path === state ||
      state.startsWith(item.path + sep) ||
      item.path.startsWith(state + sep)
    )
      throw Error('Project and engine data directories overlap')
    if (item.git) return item.path
  }
  const key = createHash('sha256')
    .update(JSON.stringify([item.id, item.host, item.path]))
    .digest('hex')
  const root = resolve(dir, 'sources', key)
  await mkdir(root, { recursive: true, mode: 0o700 })
  const env = { ...process.env }
  for (const name of Object.keys(env)) if (name.startsWith('GIT_')) delete env[name]
  env.GIT_SSH_COMMAND = ['ssh', ...ssh].join(' ')
  const git = async (...args) =>
    (
      await exec(
        'git',
        [
          '-c',
          'core.hooksPath=/dev/null',
          '-c',
          'user.name=nstack-graphs',
          '-c',
          'user.email=nstack-graphs@localhost',
          ...args,
        ],
        { cwd: root, env, timeout: 180000 },
      )
    ).stdout.trim()
  await git('init', '--bare', '-b', 'source')
  if (item.git) {
    await git(
      'fetch',
      '--no-tags',
      '--no-recurse-submodules',
      '--depth=1',
      `${item.host}:${item.path}`,
      '+HEAD:refs/heads/source',
    )
  } else {
    const temp = await mkdtemp(join(root, 'snapshot-'))
    try {
      const source = item.host
        ? [`--rsync-path=cd ${quote(item.path)} && rsync`, '--', `${item.host}:./`]
        : ['--', item.path + '/']
      const skip = [
        '.git',
        '.env',
        '.env.*',
        '*.pem',
        '*.key',
        '.ssh',
        'node_modules',
        '.build',
        '__pycache__',
        '.venv',
        '.cache',
        '.DS_Store',
      ]
      await exec(
        'rsync',
        [
          '-rlpt',
          '--safe-links',
          '-e',
          env.GIT_SSH_COMMAND,
          ...skip.map((name) => `--exclude=${name}`),
          ...source,
          temp + '/',
        ],
        { timeout: 180000 },
      )
      await git(`--work-tree=${temp}`, 'read-tree', '--empty')
      await git(`--work-tree=${temp}`, 'add', '-A')
      const tree = await git('write-tree')
      const prior = await git('rev-parse', '--verify', 'HEAD^{tree}').catch(() => null)
      if (tree !== prior) {
        const commit = await git(
          'commit-tree',
          tree,
          ...(prior ? ['-p', 'HEAD'] : []),
          '-m',
          'Folder snapshot',
        )
        await git('update-ref', 'refs/heads/source', commit)
      }
    } finally {
      await rm(temp, { recursive: true, force: true })
    }
  }
  return root
}

export function createProjects(dir, configured) {
  const machines = new Map()
  if (process.env.NSTACK_PROJECT_DISCOVERY === '1') machines.set('Linux', null)
  const mac = process.env.NSTACK_MAC_HOST
  if (mac) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9@._-]*$/.test(mac)) throw Error('Invalid NSTACK_MAC_HOST')
    machines.set('MacBook', mac)
  }
  const inflight = new Map()
  async function list(scope) {
    const aliases = configured()
    const items =
      scope === 'remote'
        ? []
        : aliases.map((id) => ({ id, name: id, group: 'Configured', git: true }))
    const warnings = []
    const sources = [...machines].filter(
      ([, host]) => !scope || scope === (host ? 'remote' : 'local'),
    )
    const results = await Promise.allSettled(
      sources.map(([machine, host]) => discover(machine, host)),
    )
    for (const [index, result] of results.entries()) {
      if (result.status === 'rejected') warnings.push(`${sources[index][0]} unavailable`)
      else
        for (const { id, name, group, git } of result.value) {
          if (!aliases.includes(id)) items.push({ id, name, group, git })
        }
    }
    return { items, warnings }
  }
  async function source(id) {
    if (!id || configured().includes(id)) return
    const machine = id.split(':')[0]
    if (!machines.has(machine)) throw Error(`Unknown project: ${id}`)
    if (inflight.has(id)) return inflight.get(id)
    const job = discover(machine, machines.get(machine))
      .catch((cause) => {
        throw Error(`${machine} unavailable`, { cause })
      })
      .then((items) => {
        const item = items.find((item) => item.id === id)
        if (!item) throw Error(`Unknown project: ${id}`)
        return materialize(dir, item).catch((cause) => {
          throw Error(`Could not snapshot ${id}. Check access and disk space.`, { cause })
        })
      })
      .finally(() => inflight.delete(id))
    inflight.set(id, job)
    return job
  }
  return { list, source }
}
