# nstack-graphs

Edit reusable workflows on a dark canvas or in the mobile list. Use the same graph from a browser, a command line or an MCP client.

Use Node 26 and `npm ci`. Run `npm run build`, then `npm start`. Open http://127.0.0.1:4318.

## First workflow

1. Select **Ship a change**, **UI craft pass**, **App release**, **Growth creative**, **One experiment**, **Adversarial loop** or **UI from inspiration**.
2. Select a step. Choose **Harness**, **Model** and **Effort**, or use **Manual**. Connect the bottom of one step to the top of another, or choose **Next step**. Save with Ctrl/Cmd+S.
3. Choose **Start a run**. Select a project if configured, enter the task and start. Open **Runs** to browse history. Each run keeps its graph version and project base commit.
4. Open a waiting step and enter evidence. Passing all incoming steps unlocks the next one. Use **Retry** for a failed step or **Rerun branch** to replace upstream evidence and repeat dependent work.
5. Use **Replay** to inspect past results. **Version history** restores an earlier graph as a draft. Save to publish the next version locally.

Graphs can contain cycles for reference maps. Execution requires at least one step and no cycles.

Use **Append workflow** to copy another graph into the draft and connect its entry steps to the current endpoints.

Right-click or double-click a graph in the sidebar to rename, duplicate, archive or move it to Trash. You can also use **…** or press **Shift+F10** on a graph. A duplicate starts with its own version and run history. **Archived** and **Trash** keep the original history and block new runs. Open either section and choose **Restore** to use a graph again.

Select a connection from a review or test step back to an earlier agent step and set **Loop back passes** to iterate. The engine collects parallel findings. The editing agent works from its last successful snapshot and sends the correction through the same checks. Keep approvals and external actions outside the loop.

## NORB mode

Start with `/norb-mode create an nstack-graphs workflow for …` in a harness connected to the [MCP endpoint](API.md#mcp), or select **New graph**. New workflows use NORB mode by default. To enable it on an older graph, click its name, check **NORB mode** and save.

Select an agent, review or prose test. **Auto** matches the step to the routing rules in [nstack](https://github.com/norbertgrzenkowicz/nstack) and adds any skills you pin. **Pinned only** uses your list. **Off** skips graph-supplied instructions. Notes, human approvals and built-in checks run without skills.

Open **Start a run → Preview skills** to include the actual task and project. The preview uses local rules without a model call. Open a step in **Runs** or **Open session → Result → Skills** to see the recorded choices and reasons, including on backup attempts.

The runner reads `~/.config/nstack/packs.json` and `managed-links.json` from an nstack sync. Update nstack and run its sync if the picker reports missing rules. For a standalone installation, set `NSTACK_SKILLS_DIR` to a trusted directory of `<id>/SKILL.md` folders including `norb-mode/graph-routes.json`. Only selected instructions go to workers.

## CLI

```sh
./cli.mjs list
./cli.mjs projects
./cli.mjs run 'Ship a change' --project app 'Add keyboard shortcuts'
./cli.mjs run 'UI craft pass' --project app 'Tighten the paywall layout'
./cli.mjs status RUN_ID
```

Pass the exact graph name or ID. Set `NSTACK_GRAPHS_URL` for another host.

## Inspect a run

Select a node on the run canvas or choose **Open session** under a step. Switch attempts to compare the formatted **Result**, **Terminal** and **Changes**. The terminal starts at the top. Turn on **Follow** to track the latest output. On desktop, drag the title bar or resize the bottom corner. On mobile the viewer fills the screen.

Set `NSTACK_REX=1` to launch workers in Rex on the server host. Install the Rex CLI and connect a Rex app to the same server. All runs share **Graph Runners** (override with `NSTACK_REX_SESSION`). Each run gets a tab on its first routed step, with a pane per attempt. **Open in Rex** selects the pane in the chosen connected app and requires **Settings → General → Remote Control** in Rex. The worker runs a headless provider CLI; the pane shows its progress and result, not an interactive chat.

The browser loads Ghostty only on demand. Live views refresh from the Rex terminal; closing the viewer does not stop work. The server saves the terminal screen and scrollback and closes each pane as soon as its attempt ends, including failures and cancellations. When the last pane closes, the run tab disappears. Results, terminal captures and patches remain in `runs.sqlite`. Without Rex, completed workers show their saved output. Previous runs and manual steps still have their results.

## Usage and cost

Each run records structured model usage per attempt in **Runs**, including retries, backups and loop iterations. The summary shows tokens, USD API-equivalent cost and subscription allowance use; the step breakdown shows each step and its attempts. The bundled worker reads usage from OpenCode (`step_finish`), Codex (`turn.completed`) and Claude Code (`result` and `rate_limit_event`) streams. It stores model IDs, token counts, provider cost and reported limit utilization only, without prompts, output or credentials.

API-equivalent cost uses provider figures or an estimate from configured rates. OpenCode can report a zero balance charge for subscription traffic. For those calls the panel uses the configured rate or shows `—` if unavailable. Estimates use flat rates and exclude peak and long-context adjustments. Token totals include fresh input, cache reads and writes, and output including reasoning once. The worker also reads Antigravity result usage when supplied. Missing attempts make totals partial.

Subscription percentages require an explicit token allowance for the model or harness. Use the actual allowance and window for your plan. Account-wide utilization appears separately. A subscription price alone cannot establish task usage.

Set `NSTACK_USAGE_CONFIG` to an optional JSON file on the server. Keys in `rates` and `plans` match `<harness>/<model>` first, then the model ID, then the harness ID. `rates` require `inputPerMillion` and `outputPerMillion`; cache rates default to zero. Plans use token limits with an explicit unit and window; the percentage is this task's captured tokens divided by the plan limit.

```json
{
  "rates": {
    "claude/opus": {
      "inputPerMillion": 15,
      "outputPerMillion": 75,
      "cacheReadPerMillion": 1.5,
      "cacheWritePerMillion": 18.75
    },
    "opencode/test/chat": { "inputPerMillion": 2, "outputPerMillion": 8 }
  },
  "plans": {
    "opencode/test/chat": { "label": "Example plan", "metric": "tokens", "unit": "tokens", "limit": 10000000, "window": "month" }
  }
}
```

An invalid configuration file is ignored with a server warning. Costs and plan percentages are recalculated from the saved usage when the panel loads.

For native checks on a MacBook, configure [MacBook verification](WORKSPACES.md#macbook-verification). Selecting a project alone grants source access only.

## Live project selection

```sh
export NSTACK_PROJECT_DISCOVERY=1
export NSTACK_MAC_HOST=build-mac
```

Set the second variable to an SSH host with noninteractive access. No project list is required. The picker reads `~/Projects` and `~/projects` on each enabled machine when **Start a run** opens, whenever the page regains focus and every 30 seconds while visible. Linux and MacBook load independently. A missing selection blocks submission until it returns or you choose another project.

The CLI and MCP `projects` command also refresh on each call. Use the returned ID, for example `./cli.mjs run 'UI craft pass' --project 'MacBook:~/Projects/app' 'Check layout'`. Discovery requires Python 3 on the selected machines and `rsync` for non-Git folders. See [Git workspaces](WORKSPACES.md) for what gets copied.

## Model handoff

Enable the installed CLIs in the runner environment, for example:

```sh
export NSTACK_HARNESSES=claude,codex,opencode,agy
export NSTACK_WORKSPACE_ROOT="$HOME/.local/share/nstack-graphs/workspaces"
```

Select **Claude Code**, **Codex**, **OpenCode** or **Antigravity** on an agent, review or prose test. The picker reads models and effort levels from that CLI on the runner. Lists are cached for one minute. **Default** uses the CLI setting.

**Grok Bot** is an external browser harness. Select it as the primary or final backup. No local CLI, model, effort or environment setting is required. When the step reaches **Waiting**, open **Runs → Copy Grok Bot handoff** and send the copied instruction to Grok Bot with nstack-graphs MCP connected. Grok Bot fetches that attempt and reports evidence via MCP. You can also paste its report and select **Pass** or **Fail**. The runner does not wake the bot automatically.

For App Store Connect, put **Human approval** before the browser step. State the app ID, build and exact allowed action. Ask for the resulting state and submission ID, or a blocker if login or a decision is needed. Keep binary uploads on the Mac.

Choose **Add backup** to add up to three alternatives to a step. Set the model and effort for each. The runner tries them in order if a harness is signed out, lacks model access, times out or returns a provider error. A negative verdict follows a configured correction loop or blocks the step. **Open session → Attempt** shows each outcome. **Retry** starts with the primary again.

Custom worker names in `NSTACK_GRAPH_WORKERS` remain routing keys for non-LLM executables such as `Xcode`. Unconfigured steps wait for manual results. The server accepts discovered projects and optional aliases. It creates separate Git worktrees and combines dependency snapshots for downstream checks. It never pushes or merges into the original branch.

Example for a local installation with authorized CLIs:

```sh
export NSTACK_HARNESSES=claude,codex,opencode,agy
export NSTACK_WORKSPACE_ROOT="$HOME/.local/share/nstack-graphs/workspaces"
export NSTACK_PROJECT_DISCOVERY=1
export NSTACK_REX=1
npm start
```

Reviews and prose tests require a structured verdict with evidence. A score threshold written in a prompt is judged by the reviewer. Approval is manual. No built-in deployment action.

See [engine](ENGINE.md) for executable contracts and recovery. See [server](API.md) for Tailscale Serve, versioned JSON files, the run database and MCP. Point a compatible Marvin or Grok client at the Serve URL with `/mcp` appended.

`nstack-graphs.service` is a user service template for a checkout at `~/Projects/nstack-graphs`. It requires `~/.local/share/nstack-graphs/service.env`. Set `TAILSCALE_HOST` there to enable Tailscale Serve access and `TAILSCALE_LOGIN` to restrict it to the owner's Tailscale login. Model routing is opt-in. Set `PATH` in the same file if the service cannot find the agent CLIs.

Without a selected project, `NSTACK_WORKSPACE_ROOT` creates one empty directory per run, shared by its steps. Use `codex` as a provider value for the signed-in Codex CLI.

The bundled model worker requires Linux Bubblewrap (`bwrap`) for managed workspaces. It mounts the main checkout and engine data read-only. Only editing steps can write their own worktree. The sandbox hides `~/.ssh` and unsets `SSH_AUTH_SOCK`. It still allows network access, reads of other local files and writes to temporary and provider state directories. Custom executables have the runner account's permissions. Only grant access to trusted users and clients.

## Optional Mac builds

Add `"Xcode":{"path":"/absolute/path/to/xcode-worker.mjs","timeoutMs":900000}` to `NSTACK_GRAPH_WORKERS`. Configure a project profile:

```sh
export NSTACK_XCODE='{"app":{"host":"build-mac","scheme":"MyApp","destination":"platform=iOS Simulator,name=iPhone 17 Pro","action":"test"}}'
```

Use a **test** step with model `Xcode` and nonempty instructions such as `Run the configured suite`. The profile fixes the SSH host, scheme, destination and action (`build` or `test`). For macOS use `platform=macOS`. The host needs a known SSH key, noninteractive login and Xcode. The worker streams `git archive HEAD` into a temporary directory on the Mac and runs `xcodebuild` there with signing disabled. Build scripts execute as the remote user. Only enable trusted projects. The checkout and derived data are removed on normal shell exit.

## Verification

Run `npm test` and `npm run build`, then `node e2e.mjs`. Set `CHROMIUM` if Chromium is outside `/usr/bin`. Run `node rex-e2e.mjs` with Rex installed to exercise real panes, parallel Git worktrees, cancellation, retirement and archived captures. Both browser tests use private data directories and no paid models. `NSTACK_DIST` selects a separate build directory for testing.
