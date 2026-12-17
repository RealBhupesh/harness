# Verification receipts

`relay receipts T1` reads task-specific records from the local trace ledger. Add `--json` for a schema-versioned result containing scope, attempt reference, run ID, configured-check hash, checked artifact and step outcomes. It does not rerun checks or call a provider. Existing runs made before receipts were added have no receipt; their absence is not a successful result.

| Record                     | Meaning                                                                                                                                                                                                                                                                                                   |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Attempt                    | Required commands and acceptance checks ran in a task worktree. Relay then pinned the candidate tree and used that tree for independent model review. Only the pinned tree can be promoted. The checks before the pin are worktree observations, not a proof that arbitrary test code didn't alter files. |
| Attempt with linked commit | Relay fast-forwarded the exact verified commit and recorded the link. A model review without an integrated commit is not the same as completed work.                                                                                                                                                      |
| Integration                | Parallel coordinator ran required and acceptance checks on the combined checkout, then confirmed the Git tree, commit and worktree still matched. A receipt marked fail can refer to a proposed merge commit that was reverted or paused for inspection; its SHA is not evidence of approval.             |

A check is **pass** only after its operation succeeds. **Fail** means a failed assertion, nonzero command exit or other error; command failures include the exit code. **Skipped** means the run stopped before starting that planned check. **Interrupted** denotes a reported budget interruption. If a process died between start and finish, the receipt remains **incomplete**, and its outcomes are **unknown** until a later invocation produces its own verified receipt. The trace may contain more details, but an incomplete receipt never substitutes for a pass. Replay can reuse the durable independently verified response without issuing a second model call; the run still follows its normal recovery checks.

The configuration hash covers the check definitions and the attempt's configured verifier role. These records aren't signed attestations, don't promise all possible checks were configured, and don't certify the current checkout after subsequent edits. They assume Relay's normal trust boundary: repositories and test scripts run in an appropriately isolated environment. Use `relay status --require-complete` when checking whether the entire plan has finished, not just whether a single attempt passed.

## Reproduce without a model account

```sh
pnpm build
node examples/mock-demo.mjs /tmp/relay-receipt-demo-new --parallel
cd /tmp/relay-receipt-demo-new
node /absolute/path/to/harness/dist/src/cli.js receipts T1
```

Use a new destination. The demo's worker-attempt receipt links to its worktree commit, and the separate integration receipt links to the combined commit. The regression suite also covers a worker claiming success with a failing required command, interrupted verification before a terminal receipt, an interrupted commit link recovered without a second integration commit, and a mutating check that invalidates integration.
