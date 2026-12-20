# nstack-graphs

Edit reusable workflows on a dark canvas or in the mobile list. Use the same graph from a browser, a command line or an MCP client.

Use Node 26 and `npm ci`. Run `npm run build`, then `npm start`. Open http://127.0.0.1:4318.

## First workflow

1. Select **Engineering**, **Design** or **Bug fix**. Use the copy icon to make a variation.
2. Select a step to edit instructions, model and type. Connect the bottom of one step to the top of another, or choose **Next step**. Save with Ctrl/Cmd+S.
3. Open **Runs**. Enter the task and start. Each run keeps the graph version it started with.
4. Open a waiting step and enter evidence. Passing all incoming steps unlocks the next one. Use **Retry** for a failed step or **Rerun branch** to replace upstream evidence and repeat dependent work.
5. Use **Replay** to inspect past results. **Version history** restores an earlier graph as a draft. Save to publish the next version locally.

Graphs can contain cycles for reference maps. Execution requires at least one step and no cycles. The Activation map illustrates a reference graph.

Use **Append workflow** to copy another graph into the draft and connect its entry steps to the current endpoints. Select the graph name to archive it. Restore it from **Archived** in the sidebar. Archiving preserves history.

## CLI

```sh
./cli.mjs list
./cli.mjs run Engineering 'Add keyboard shortcuts'
./cli.mjs run auto 'Fix a crash on launch'
./cli.mjs status RUN_ID
```

`auto` chooses Bug fix for bug, regression, crash or fix. It chooses Design for design, prototype, layout or mockup. Other tasks use Engineering. Pass the exact graph name or ID to override. Set `NSTACK_GRAPHS_URL` for another host.

## Model handoff

Model names are routing keys. Unconfigured steps wait for manual results. To enable automatic work, point the server at a **disposable, isolated workspace**. Only grant graph access to people and clients you trust to direct those workers. The server does not create a sandbox. Each configured worker runs with its account's permissions. Do not mix concurrent editing runs in the same workspace.

Example for a local OpenCode and Antigravity installation with authorized models:

```sh
export NSTACK_WORKSPACE=/absolute/path/to/isolated-worktree
export NSTACK_MODELS='{"Astra":"openai/gpt-6.3-astra","Helium":"agy/gemini-helium-high","DeepSeek":"opencode-go/deepseek-v4.1-flash","Luna":"openai/gpt-6-luna"}'
export NSTACK_GRAPH_WORKERS="$(node --input-type=module -e 'console.log(JSON.stringify(Object.fromEntries(Object.keys(JSON.parse(process.env.NSTACK_MODELS)).map(key=>[key,process.cwd()+"/model-worker.mjs"]))))')"
npm start
```

Reviews and prose tests require a structured verdict with evidence. A score threshold written in a prompt is judged by the reviewer. Approval is manual. No built-in deployment action.

See [engine](ENGINE.md) for executable contracts and recovery. See [server](API.md) for Tailscale Serve, versioned JSON files, the run database and MCP. Point a compatible Marvin or Grok client at the Serve URL with `/mcp` appended.

`nstack-graphs.service` is a user service template for a checkout at `~/Projects/nstack-graphs`. It requires `~/.local/share/nstack-graphs/service.env`. Set `TAILSCALE_HOST` there to enable Tailscale Serve access and `TAILSCALE_LOGIN` to restrict it to the owner's Tailscale login. Model routing is opt-in. Set `PATH` in the same file if the service cannot find the agent CLIs.

For separate working directories, set `NSTACK_WORKSPACE_ROOT` to an absolute path instead of `NSTACK_WORKSPACE`. Each run starts in an empty `<root>/<run-id>` and shares it across its steps and retries. This keeps simultaneous runs apart. It does not check out an existing repository. Use `codex` as a provider value to run the signed-in Codex CLI with its default model. Codex reviews and tests use its read-only sandbox.

## Verification

Run `npm test` and `npm run build`, then `node e2e.mjs`. Set `CHROMIUM` if Chromium is outside `/usr/bin`. The browser test uses a new private data directory.
