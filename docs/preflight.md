# Preflight before you run

From the top of a target Git worktree, run:

```sh
relay preflight
relay preflight --json
```

Preflight shows the recorded execution source, current and expected branch, active and ready task IDs, configured provider roles, and saved or configured worker width. It checks for observable blockers such as uncommitted changes, an in-progress Git operation, a missing active worktree, missing mock scripts, a plan with no runnable task, an exhausted cap, or a verification check outside Relay's current command/path policy.

| Result            | What it means                                                                                                                                                    |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `blocked`         | A known blocker needs attention. Preflight exits with status 2.                                                                                                  |
| `ready_to_plan`   | No existing plan and no static blocker for planning was found.                                                                                                   |
| `ready_to_run`    | A saved plan has runnable tasks and no static blocker was found.                                                                                                 |
| `ready_to_resume` | Existing task or integration state can be handled by the normal resume command.                                                                                  |
| `cleanup_only`    | A parallel integration has pending cleanup and a saved cap is exhausted. Resume can reconcile and clean up locally; preflight is not authorizing new model work. |
| `complete`        | The saved plan is finished with no pending task or integration state.                                                                                            |

The last five outcomes exit 0 even if warnings remain; CLI inspection errors exit 1. Use the JSON checks for the details rather than treating exit 0 as proof a run will succeed.

Preflight is a point-in-time check, not a permit or a sandbox. It does not create runtime files, acquire/remove a lock, run project scripts, invoke a model, test quota/authentication, or guarantee a future command result. Git inspection disables lazy fetches and optional index writes. If filters are configured, preflight checks staged and untracked changes without loading tracked file contents; it reports that unstaged tracked changes still need inspection. The JSON property `checkout.worktreeScan` distinguishes `root` from `index_and_untracked`. In partial mode, a nonzero dirt count is a known lower bound, and `null` means no dirt was found in the inspected subset, not that the checkout is clean. Submodule worktree dirt is not checked. A lock warning based on PID visibility is not proof of process ownership. Use trusted repositories and an isolated runtime for actual execution. For proof of work already checked, use `relay receipts`; for a whole-plan completion gate, use `relay status --require-complete`.

## Exercise the operator workflow offline

```sh
pnpm build
node examples/operator-stress.mjs /tmp/relay-operator-stress-new
```

Use a new destination. The recipe creates a local twelve-task mock plan, with four workers and staged dependencies. It interrupts only its own compiled coordinator just after the first merge, before combined integration checks. It inspects recovery three times, checks that the report does not claim completion, resumes with a bounded batch, then finishes and verifies every task's commit-pinned integration receipt. It leaves the synthetic fixture and its report available for inspection; it never contacts a model or modifies an existing checkout. The printed wall time measures this local fixture, not model or production performance.
