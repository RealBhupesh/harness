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

Preflight is a point-in-time check, not a permit or a sandbox. It does not create runtime files, acquire/remove a lock, run project scripts, invoke a model, test quota/authentication, or guarantee a future command result. Git status skips the dirt check if filters are configured, and excludes submodule worktree dirt. A lock warning based on PID visibility is not proof of process ownership. Review warnings, use trusted repositories, and use an isolated runtime for actual execution. For proof of work already checked, use `relay receipts`; for a whole-plan completion gate, use `relay status --require-complete`.
