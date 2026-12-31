# Workflow engine

Run statuses: `running`, `waiting`, `failed`, `passed`, `cancelled`.
Step statuses: `pending`, `running`, `waiting`, `failed`, `passed`, `cancelled`.

Call `createEngine(dir)` with a private state directory.
`start(graph, task, project?)`, `get(runId)` and `action(runId, { action, nodeId, attempt, output })`
return a run. `list(graphId)` returns newest first. Omit graphId for all runs.
`projects()` lists configured names. `await recording(runId, nodeId, attempt)`
retrieves live or archived output. `await cleanup()` runs the hourly sweep on demand.

All incoming edges must pass. Edge labels are descriptive. All ready handoffs
open together. `pass` or `fail` resolves a waiting step. `retry` starts one
failed step again. `cancel` stops unfinished work. `resume` reopens cancelled
work or recovers an interrupted run. Passed steps stay passed on resume.

Use `action(id, { action: 'restart', nodeId, output: 'Correct the input' })`
on a passed or failed step, even in a completed run. The reason is optional.
The engine resets the selected step and all downstream steps, including shared
gates. It stops affected workers and starts the selected step again. Other
branches retain their results and active jobs. Attempts accumulate. Earlier
evidence stays in events and replay. Resume a cancelled run before restarting.

```js
import { createEngine, replay } from './engine.mjs'

const engine = createEngine('./data')
const run = engine.start({
  id: 'demo', version: 1, name: 'Check artifact',
  nodes: [
    { id: 'work', kind: 'agent', prompt: 'List the changed files' },
    { id: 'check', kind: 'test', prompt: 'contains: engine.mjs' }
  ],
  edges: [{ source: 'work', target: 'check' }]
}, 'Report changes')
if (run.steps.work.status === 'waiting') {
  engine.action(run.id, { action: 'pass', nodeId: 'work', attempt: run.steps.work.attempts, output: 'engine.mjs' })
}
const firstFrame = replay(engine.get(run.id), 1)
engine.close()
```

## What executes

- Agents, reviews and prose tests default to manual handoff. Approvals always
  wait for a person. Supply nonblank `output` with `pass` or `fail`.
- Notes publish their prompt or label immediately.
- Grok Bot is an external handoff. Its attempt waits for evidence without allocating a worker slot, Rex pane or worktree. It can follow a local provider failure as the final backup. A retry starts at the primary harness.
- Tests with blank prompts or `nonempty` check each direct input for nonblank
  text. `contains: text` checks for a case-sensitive literal in at least one
  direct input. Root tests use the task. These checks always run locally.
  Retrying a deterministic failure checks the same inputs. Restart an upstream
  step to supply corrected evidence.
- A failed step blocks its descendants. Other branches can still advance.
  While any worker runs, the run reports `running`. Otherwise `failed` takes
  precedence over `waiting`.
- A loop edge (`loop` 1–20) goes from a review or prose test step back to an
  earlier agent step. It is not a dependency edge: non-loop edges must stay
  acyclic. A negative JSON verdict or a manual fail records the failed review.
  The engine lets parallel checks finish and sends one `correction` containing
  their findings to the editing agent. All checks on the edited work run again.
  A rejection at the edge's `loop` limit blocks the entire correction, as do
  unresolved worker errors, a human decision or an external handoff in the
  affected branch. Provider failures do not count as review rejections.
  The Ship a change and UI craft pass templates allow two corrections per
  check. Saved runs always use the edges pinned at launch.
  A passing review continues to its downstream steps. Project retries with a
  correction start from the target's previous attempt snapshot.

## Skill selection

At run start the engine resolves NORB rules from `norb-mode/graph-routes.json`. Auto considers the step label and prompt first. A contextual rule can require a second phrase in the task, workflow, project or step. Otherwise the task, workflow name and project supply fallback matches. Root `Package.swift`, Xcode project and `tsconfig.json` files supply language hints. A prose test can use a committed `verify-*` skill when the project has one or the step names its target.

Auto selects up to three specialists plus a matching playbook and design precedence where applicable. Naming `/skill-id` in step instructions gives that installed skill priority. Pins are required and deduplicated. A missing routing table produces a warning; manual pins still work. Selection is rule-based. A harness may independently use its native skills.

The run stores IDs, reasons and content digests. SQLite stores each selected document once in `skill_documents`. Each retry, branch rerun and backup uses that run's saved instructions. New runs read the current files. The combined document limit is 120 KiB per node.

## Optional local workers

`NSTACK_HARNESSES` enables the bundled worker for explicit harness selections. Each attempt checks its model and effort against the CLI catalog. A failed availability check, a timeout or a provider failure (bundled worker exit 75) advances to the next backup on that node. Each launched attempt gets its own recording and, for project runs, a new worktree from the same upstream snapshots. Earlier attempts stay in the event log. A rejected or malformed verdict, cancellation or workspace failure does not advance to a backup. Retry and branch restart reset the order.

Set `NSTACK_GRAPH_WORKERS='{"local":"/absolute/path/to/trusted-worker"}'`
before creating the engine. Each exact model name maps to one trusted executable.
Direct workers inherit the server environment. Rex workers inherit the pane
environment plus `PATH` and `NSTACK_*` from the server via a private Unix socket.
The same socket carries the request and result, so terminal output is never
parsed to decide whether a gate passed. Use a worker that treats
inputs as data. The graph supplies neither a command nor arguments.

The worker receives one JSON line on stdin with `runId`, `task`, `node`,
`attempt` (starts at 1) and `inputs` (direct dependency IDs to outputs), plus
`correction` after a reviewer loop rejection.
If selected, `skills` contains ordered `{id,body}` entries. The bundled worker includes those instructions in the prompt. Custom workers decide how to consume them.
Managed workers start in `NSTACK_STEP_CWD`. Project runs set `NSTACK_RUN_PROJECT`.
Reviews and tests get `NSTACK_READ_ONLY=1`; custom workers must enforce this.
Exit 0 and keep stdout and stderr within 64 KiB each. Nonzero exits fail with
stderr or a diagnostic. For agents, nonblank stdout is the result. For reviews
and prose tests, stdout must be exactly one JSON object with two fields:

```json
{"passed":false,"output":"The mobile layout clips the submit button."}
```

`passed` must be a boolean and `output` a nonblank string. A negative verdict
records the evidence and fails the step. Invalid JSON, extra keys, wrong types
and blank evidence also fail. Write logs to stderr.

`NSTACK_GRAPH_WORKER_TIMEOUT_MS` defaults to 300000 (five minutes). Override
per model with `NSTACK_GRAPH_WORKERS='{"local":{"path":"/absolute/path/to/worker","timeoutMs":900000}}'`.
Timeouts are integer milliseconds from 1 through 2147483647.

Up to eight workers run concurrently per run. `start` and `action` return
the current snapshot immediately. Poll `get` or `list` while `running`.
Each result is saved as it arrives and can unblock more work. Keep the engine
open while workers run.

## Recovery

`runs.sqlite` stores the graph snapshot, decisions and event history together.
Each event has an ISO timestamp `at`, `nodeId` (`null` for run transitions),
`status`, `output` and `attempts`. `replay(run, count)` returns the state after
the first `count` events without executing work. Omit `count` for the full run.

The engine checkpoints before launching workers. Cancel stops local workers
and discards late results. A second process can cancel too. The owner checks
for external cancellation every 500 ms. On Unix, cancellation and timeout
target the worker's process group. They cannot undo earlier side effects.

`close()` stops owned workers and releases ownership. After close or a crash,
use `resume` on the interrupted `running` run. Resume is rejected while its
owner is live. After interruption or cancellation, uncertain worker outcomes
go to manual review. Verify before retrying, especially after a crash where
a worker may have outlived its parent.
Use `node --test engine.test.mjs` for offline tests with local fixtures.
