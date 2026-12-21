# Git workspaces

Set `NSTACK_PROJECTS` before starting the engine. Use local Git repositories with
at least one commit and Git 2.38 or newer. Keep the private engine state directory
outside the project checkouts.

```sh
export NSTACK_PROJECTS='{"app":"/home/me/Projects/app","docs":"/home/me/Projects/docs"}'
```

Select a project by its configured name, for example `app`. Paths from a graph
or run request do not select repositories. `createWorkspaces(dir).list()` returns
the configured names. Keep the mapping stable while runs are open.

`init(run)` pins the project's current commit and branch. Uncommitted changes
stay in the original checkout. Each routed attempt gets a separate `nstack/…`
branch and linked worktree under `dir/workspaces`. Parallel agents can edit the
same paths independently. Git worktrees share repository metadata. The worker
launcher must restrict access to the original checkout and enforce the
`readOnly` flag on reviews and tests.

`prepare(run, request)` follows incoming edges through manual and built-in steps.
It combines the latest successful dependency snapshots with Git's three-way
merge before starting the worker. A conflict stops the step. Restart the
conflicting agent with corrected instructions, then retry downstream work.
Unrelated branches stay separate. To review all edits together, connect every
editing branch to one routed review or test.

`finish(run, request, success)` snapshots successful agent edits on the attempt
branch. On failure it reads the working files through a temporary index, leaving
the worker's staging area intact. Save the returned `diff` and `branch` with
the step event. The patch covers the worker's changes relative to its combined
inputs, including committed edits, new non-ignored files and binary patches.
An unchanged review has an empty patch. Treat stored patches as project data.
The branch on a combined review contains its input history.

## Integration and retention

Inspect the returned branch in the project repository, for example with
`git diff HEAD...nstack/<id>`. Integrate it yourself when ready. The engine
never merges into the original branch or pushes changes.

The engine calls `clean(run)` at completion and sweeps hourly. Passed runs
are eligible immediately, failed runs after
48 hours, and cancelled or abandoned runs after 7 days, measured from
`updatedAt`. Waiting and running runs stay intact. Cleanup only considers
recorded attempts. It skips dirty, ignored-file-bearing, locked or unmerged
worktrees. Git must confirm the tip is in the original target branch's history.
A squash merge does not establish ancestry. For a detached project HEAD the
target is the pinned commit. Cleanup never forces removal. Snapshot metadata
remains in SQLite for restarts, and saved patches outlive the worktrees.

Without a project, `NSTACK_WORKSPACE_ROOT` selects an absolute scratch root.
Steps and retries share `<root>/<run-id>` within a run. Scratch directories
are removed only when empty, using the same retention windows. With neither setting, the worker keeps its default
working directory.
