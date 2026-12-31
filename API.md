# Graph server

Use Node 26. Run `npm ci`, `npm run build`, then `npm start`. Open
`http://127.0.0.1:4318` or `http://localhost:4318`. The server binds to
IPv4 loopback and serves `dist/`. `PORT` overrides 4318. `DATA_DIR` defaults
to `~/.local/share/nstack-graphs`. Run `npm test` for the HTTP, MCP and engine tests.

## Access

Local processes are trusted. Browser requests must use the same origin.
There is no local login. The server checks Host and any Origin before serving
files, JSON or MCP. It rejects forwarded requests to the local hostnames.

For private remote access, set `TAILSCALE_HOST` before starting the server.
Use your machine's full Tailscale DNS name and port, without a scheme or path.
Without this setting the server accepts only local hostnames.

```sh
export TAILSCALE_HOST=graphs.example.ts.net:8443
npm start
```

In another terminal, point Tailscale Serve at the loopback listener:

```sh
tailscale serve --bg --https=8443 http://127.0.0.1:4318
```

Open `https://` followed by your `TAILSCALE_HOST`. Serve must preserve Host,
strip client identity headers and set `Tailscale-User-Login`. Only users with
that identity and access under the tailnet policy can connect. Set
`TAILSCALE_LOGIN` to a single exact login on the server to restrict access
further. All admitted users can read, edit and execute every graph. Do not
expose the listener through a generic proxy that accepts client identity headers.

## HTTP

Send `Content-Type: application/json` for writes. Errors are `{"error":"…"}`.
Creation returns 201. Other successes return 200. Invalid data returns 400,
denied access 403, missing resources 404, stale writes or run state conflicts
409, oversized bodies 413 and incorrect media types 415.

| Method and path | Request | Result |
| --- | --- | --- |
| GET `/api/graphs` | | Array of full current graphs |
| POST `/api/graphs` | `{name,nodes,edges,norbMode?}` | Graph at version 1 |
| GET `/api/graphs/:id` | | Current graph |
| PUT `/api/graphs/:id` | Full graph with current `id` and `version` | Graph with next version |
| GET `/api/graphs/:id/history` | | Full snapshots, newest first |
| GET `/api/graphs/:id/snapshot.svg` | Optional `?version=1` | SVG, latest by default |
| GET `/api/graphs/:id/runs` | | Runs, newest first |
| GET `/api/models` | | Enabled harness IDs and custom worker names |
| GET `/api/models/:harness` | | `{models:[{id,name,efforts,group?,default?}],warning?}` from the selected CLI |
| GET `/api/usage/config` | | Validated operator `{rates,plans}` from `NSTACK_USAGE_CONFIG`, or empty objects when unset |
| GET `/api/skills` | Optional `?query=layout` | `{ready,items:[{id,description}]}`. `ready` indicates that NORB routing rules are installed. |
| POST `/api/skills/preview` | `{id,task?,project?}` or `{draft,task?,project?}` | Skill plan by node ID. A draft uses the graph creation format. |
| GET `/api/projects` | Optional `?details=1&scope=local` or `remote` | Current project IDs. Detailed response: `{items:[{id,name,group,git}],warnings}` |
| POST `/api/graphs/:id/runs` | `{task,version?,project?}` | Run on the current snapshot |
| GET `/api/runs/:id` | | Run |
| GET `/api/runs/:id/steps/:nodeId/:attempt` | | Terminal capture (`vt`, `cols`, `rows`), `live`, `available`, `diff`, `branch`, optional `pane` and `clients` |
| POST `/api/runs/:id/steps/:nodeId/:attempt/focus` | `{clientId}` with same-origin `Origin` | Select the stored pane in a connected Rex app |
| POST `/api/runs/:id` | `{action,nodeId?,attempt?,output?}` | Updated run |

Each graph counts runs from `runNumber: 1` in creation order across all graph versions. Retries and branch reruns keep their number. Use the run's `id` for API calls.

Example creation body:

```json
{
  "name": "Ship",
  "nodes": [
    {"id":"plan","label":"Plan","kind":"agent","model":"Opus","prompt":"Write a plan","x":0,"y":0},
    {"id":"gate","label":"Approve","kind":"approval","model":"","prompt":"","x":0,"y":150}
  ],
  "edges": [{"id":"e1","source":"plan","target":"gate","label":"proposal"}]
}
```

All shown fields are required. Set optional `archived` to `true` in a PUT or
MCP patch to hide a graph from the sidebar and prevent new runs. Set it to
`false` to restore it. Set both `archived` and `trashed` to `true` to move it
to Trash, or both to `false` to restore from Trash. Existing runs and versions
remain available. Neither operation cancels running work.
Kinds are `agent`, `review`, `test`, `approval`
and `note`. IDs use 1–128 ASCII letters, digits, `_` or `-`, excluding
Object prototype names. All nodes and edges share one unique ID space. Both
endpoints must exist. Empty graphs and cycles can be saved but cannot run.
An edge may set `loop` to an integer 1–20 to point from a review or test step
back to an earlier agent step. Loop edges are not dependencies; a negative
verdict resets the target agent and its descendants with the reviewer output
as `correction`, up to that many review attempts. A `test` node with an empty
prompt, `nonempty` or `contains: text` runs as a local built-in check. A
`contains:` check reports the matched or missing text in its step output so
downstream checks can inspect it; MCP `follow` omits its prompt-derived
evidence while keeping bounded, redacted output from built-in nonempty checks.
A built-in test cannot use a loop edge or an external handler.
Limits are 1,000 nodes, 5,000 edges, 2,000,000 bytes per stored graph and
3 MiB per request. Coordinates range from -1,000,000 to 1,000,000.

For an explicit harness, set `harness` to `claude`, `codex`, `opencode` or `agy` and `model` to its catalog ID. Set `effort` to a listed variant. Omit it for the CLI default, except for Antigravity models with effort-specific IDs. `backups` is an optional ordered array of up to three selections. Example node:

```json
{
  "id":"plan","label":"Plan","kind":"agent","prompt":"Write a plan","x":0,"y":0,
  "harness":"claude","model":"opus","effort":"high",
  "backups":[{"harness":"opencode","model":"openai/gpt-6.3-astra","effort":"medium"}]
}
```

An attempt on a backup has a one-based `backup` index in its step and events. Without `harness`, `model` remains a configured worker name or manual handoff.

For Grok Bot use `"harness":"grokbot","model":"Grok Bot"` without `effort`. The model catalog marks it `external`. Use it alone or as the last backup for an agent, review or prose test. It waits for evidence without launching a process. It cannot replace a human approval or a built-in check.

`norbMode` defaults to `true` on creation. Older snapshots without this field inherit Off. Omit a node's `skills` to inherit the workflow default, or set one of:

```jsonl
{"mode":"auto","pins":["better-layout"]}
{"mode":"pinned","pins":["write-swift","playbook:feature"]}
{"mode":"off"}
```

Use up to eight distinct catalog IDs. Auto accepts zero pins. Pinned mode requires at least one to run. Missing pins prevent execution. Notes and approvals reject skill settings. Built-in tests ignore them. Previewing a project may fetch its Git or folder snapshot. It starts no workers. The run freezes `skillPlan[nodeId]` with `mode`, `items` containing `id`, `reason`, `digest`, and an optional `warning`. Skill bodies are omitted from previews and run records. The external worker receives them through `grokbot_handoff`.

Snapshots live in `graphs/<id>/<version>.json` under the data directory.
Each save links a complete file into the next unused version. On 409, fetch
the current graph and merge before retrying. To restore, submit old content
with the current version. This adds a snapshot. Runs live in `runs.sqlite`.
Include the version you reviewed when starting a run. A mismatch returns
409 without starting work. Omit it to run the latest version unconditionally.

Completed model attempts include `usage` on their run event (`version`, `source`, `tokensKnown`, `models` with `harness`, `model` and `input`/`cacheRead`/`cacheWrite`/`output`/`reasoning` counts, optional provider `reportedCostUSD`, and optional reported `allowances`). Usage is stored with the run, so replay and reloads keep each attempt once. Set `NSTACK_USAGE_CONFIG` to a JSON file of per-model rates and token plans as described in the README. The panel derives costs and percentages from the saved raw counts.

Use `pass` or `fail` with a node ID and evidence in `output`. Use `retry`
for a failed node or `restart` with `nodeId` to rerun that node and its
downstream branch. Nonblank `output` on `restart` or `retry` becomes the next
attempt's `correction`; a corrected agent builds on its own latest successful
attempt snapshot when one exists, as with loop correction. Include the current
`attempt` when acting from a snapshot. A stale explicit `attempt` on `restart`
or `retry` returns 409. The original task, graph version, attempt history,
saved branch records and approval restrictions stay unchanged. Use `cancel` or
`resume` for a whole run. Passing or restarting an approval node requires a
same-origin HTTP request with an `Origin` header. The check uses the run's
saved graph, even after edits. MCP cannot pass or directly restart an
approval. Origin checks rely on the trusted local process boundary. See
[ENGINE.md](ENGINE.md) for worker configuration and status.

## MCP

Connect a Streamable HTTP client to `http://127.0.0.1:4318/mcp` or the
Serve origin plus `/mcp`. The endpoint is stateless and uses POST. The SDK
handles initialization and content negotiation. Tools return JSON as text,
except `render`, which returns SVG text. Tool errors set `isError`.

| Tool | Arguments |
| --- | --- |
| `list` | `{includeTrashed?}` returns graph IDs, names, versions and archive flags. Excludes Trash by default |
| `read`, `render` | `{id,version?}` |
| `query` | `{text,id?}` searches current graphs by case-insensitive substring. Excludes Trash unless an ID is supplied |
| `create` | `{name,nodes,edges,norbMode?}` |
| `patch` | `{id,version,name?,nodes?,edges?,archived?,trashed?,norbMode?}` replaces supplied fields, including entire arrays |
| `models` | `{harness?}` returns available harnesses and custom workers or the requested model catalog with effort levels |
| `skills` | `{query?}` searches skill and playbook IDs and descriptions |
| `preview_skills` | `{id,task?,project?}` or `{draft,task?,project?}` previews automatic matches and pins |
| `history` | `{id}` |
| `projects` | `{}` returns live project IDs and configured aliases |
| `changes` | `{runId,nodeId,attempt,offset?}` reads a saved Git patch. Pass `next` as `offset` until `next` is null. |
| `graph_execute`, `execute` | `{id,task,version?,project?}` starts only if the optional version matches the current graph |
| `grokbot_handoff` | `{runId,nodeId,attempt}` reads the task, step prompt, direct inputs and selected skill bodies for a currently waiting Grok Bot attempt. Returns an error for stale attempts or other nodes. |
| `actions` | `{runId}` reads a run. Add `action`, `nodeId`, `attempt` and `output` as for HTTP to update it. |
| `follow` | `{runId,after?,waitMs?}` reads compact run progress. Omit `after` for an immediate first read. Pass the previous event count as `after` to wait up to `waitMs` (default 20000, max 25000 ms). Returns `cursor`, `runId`, `run` identity, `status`, `interrupted`, `timedOut`, `active` and `waiting` steps with kinds, passed or failed `steps` with bounded output and saved `branch`, new `events` with bounded evidence, and `branches` for completed attempts. Read-only; never retries or starts runs. |

`follow` returns immediately on the first read, new events, waiting steps,
terminal run status, a detected ownerless interrupted running job, or the wait
timeout. Evidence fields are limited to 500 characters. Before truncating, it
replaces literal, trimmed and JSON-escaped exact copies of nonblank run task,
node prompts (including note content) and selected frozen skill bodies with
`[redacted]` in step output, event output and corrections. Whitespace-only
values are ignored. Only built-in `contains:` checks also add their trimmed
operand to the redaction list; notes are redacted as full prompts only.
Redaction scanning shares a 64 MiB work budget across all steps and events in
one snapshot. Once the budget is exhausted, the remaining evidence becomes
`[redacted]` without further scanning. It omits note prompts and
prompt-derived `contains:` check evidence, while keeping bounded, redacted
output from built-in nonempty checks. It also omits full diffs and terminal
captures. This exact-copy filter does not detect paraphrases or arbitrary
sensitive worker output; `follow` uses the same authorized access as
`actions`, which still returns full unredacted results. A timeout returns
`timedOut: true` with the current `cursor` so the caller can follow again.

For `pass` or `fail`, send the reviewed `steps[nodeId].attempts` as `attempt`.
For `restart` or `retry`, an optional explicit `attempt` must match the current
step attempts; a stale attempt returns 409. On 409, review the new evidence
before deciding again.

The handoff is a read, not a reservation. Report the result with `actions` using the same `runId`, `nodeId` and `attempt`, plus `action` and nonblank `output`. The MCP server grants its normal graph access to connected clients. The copied instruction contains no credential and does not grant access.

`changes` returns the project, pinned `base`, attempt `start`, `branch` and
successful `tip`, plus up to 16,384 characters of `patch`. Each patch is
relative to its own start. After corrections, inspect the full base-to-tip
diff before integration. A null tip means the patch records unverified work
from an unsuccessful attempt. A branch name records where work was created.
The branch might already have been cleaned up. No terminal recording is sent.

Only the web UI can retry an approval or restart a branch that would reset
a waiting or decided approval. A supervisor may correct work upstream of
an approval that has yet to open.
