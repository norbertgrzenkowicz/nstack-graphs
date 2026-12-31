# Git workspaces

## Discovery

The server reads directory names on demand. Set `NSTACK_PROJECT_DISCOVERY=1` for Linux and `NSTACK_MAC_HOST` for a Mac SSH host. Both check `~/Projects` and `~/projects`, counting the same directory once on case-insensitive filesystems. Entries include top-level project folders and one level of nested Git checkouts inside non-repository folders. Hidden non-project state and non-Git symlinks are skipped.

Each start rechecks the ID against its source. The directory listing never transfers project contents. Only the chosen project is prepared:

- Local Git: use the current commit in place as the worktree base.
- Mac Git: fetch the checked-out commit over SSH, excluding uncommitted changes.
- Other folders: copy a snapshot with `rsync`, skipping Git metadata, `.env` files, keys, common caches and unsafe links. Git ignore rules apply when recording the snapshot.

For Mac and folder snapshots, the server reuses a local bare Git repository under `DATA_DIR/sources/` per source. Branches and worktrees live on the Linux runner. Selecting the Mac as a source does not write changes back to the Mac. The optional Xcode worker runs builds there. Existing runs keep their original base when the picker refreshes.

## MacBook verification

Set `NSTACK_MAC_RUNNERS` to the absolute path of a private JSON file on the server. `NSTACK_MAC_HOST` selects the trusted SSH destination. The Linux model sandbox never receives SSH credentials. Only the server operator can authorize which Git trees and Make targets run on the Mac account. Review all code and dependencies in each tree before granting access. The temporary Mac checkout isolates files from the original project. It does not sandbox target commands from the account.

Example profile with placeholder Git IDs:

```json
[
  {
    "project": "MacBook:~/Projects/app",
    "graphId": "craft",
    "version": 1,
    "base": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "timeoutMs": 2400000,
    "npmCi": "e2e",
    "targets": ["check", "verify", "verify-ios"],
    "steps": {
      "capture": {
        "phase": "before",
        "trees": ["bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"],
        "required": ["web-*/phone.png", "ios-*/**/*-comparison.png"]
      },
      "build": {
        "phase": "after",
        "trees": ["cccccccccccccccccccccccccccccccccccccccc"],
        "required": ["web-*/phone.png", "ios-*/**/*-details.png"]
      }
    }
  }
]
```

Use the full run base commit and `git rev-parse '<commit>^{tree}'` for each permitted snapshot. Add `runId` to restrict the profile to one run. For a branch restart, `resumeAttempt` on a step can include an earlier successful snapshot from that step in the same pinned run. Its tree must also be authorized. New trees stop before SSH. The saved branch or patch remains available for review.

`before` runs verification before the agent inspects the baseline read-only. `after` verifies the agent's finished tree. The Mac uses an empty temporary checkout, offline Go dependencies and optional offline `npm ci` without install scripts. Targets run serially under a per-account lock. Use only fixture targets that own their port, database and simulator. Optional `timeoutMs` overrides the worker timeout for these steps only. It covers the model and verification together.

Fresh PNG and JPEG files from `var/proof/` and matching `doctor.json`, `installation.json` and `junit.xml` reports return to `DATA_DIR/proof/<attempt-key>/`. Each required glob must match an image. The runner checks the manifest against the Git tree and mounts proof read-only as `.nstack-proof-<step-id>/` in dependent workspaces, including disposable QA clones. An offline host, missing image or failed target fails the step. The runner never pushes to the source repository.

## Optional fixed aliases

Set `NSTACK_PROJECTS` before starting the engine. Use local Git repositories with
at least one commit and Git 2.38 or newer. Keep the private engine state directory
outside the project checkouts.

```sh
export NSTACK_PROJECTS='{"app":"/home/me/Projects/app","docs":"/home/me/Projects/docs"}'
```

Select an alias by its configured name, for example `app`. Arbitrary paths from a graph or run request do not select repositories. Keep the mapping stable while runs are open.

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

For project tests, the bundled model runs build and test commands in a
disposable shared clone (`NSTACK_TEST_CWD`) of the combined commit. The clone
shares object storage with the attempt worktree and keeps full history for
ancestry checks; its Git metadata and the original worktree
(`NSTACK_STEP_CWD`) stay read-only. A passing test that changes tracked files
fails the workspace check. Build outputs are discarded after the attempt, so
include the observed results in the verdict. Reviews run in their read-only
worktrees.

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
