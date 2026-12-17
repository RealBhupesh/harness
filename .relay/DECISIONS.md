# Decisions

## Subscription efficiency (E2)
Use the human's existing subscriptions through official CLI authentication, not a separate $20 API budget. Require ChatGPT or Claude OAuth login per call and strip API/third-party billing environment configuration; pause rather than silently switch billing. CLI subscription cost is zero recorded incremental API spend, excluding monthly fees; reported API-equivalent cost is separate. Native completion limits are prompt targets, and valid native usage is charged even for malformed or failed decisions. Unknown provider consumption cannot be reconstructed.

Use bounded automatic batches with one cumulative token/cost/time ledger for planning and workers. Count failed and resumed attempts, including parallel workers. Include planner responses and wall time in durable accounting; terminal parallel journals remain checkpoint authority, so planner usage updates that journal before the root checkpoint. Persist failed-call usage receipts before charging and reconcile uncharged receipts once after a crash. Never convert an invalid decision to a tool proposal. Native watchdogs survive parent death; quota/auth/protocol pauses retain work without retry storms.

Preserve every executable check. Save tokens with bounded context, identical observation removal only when it reduces bytes, targeted patches and related operation batches; do not cache mutable command-test successes. Default economy concurrency is one, with explicit bounded parallelism. Apply low worker effort to Codex; defer Claude effort configuration and retain its native default. Live performance/quality claims require actual measurements on compatible CLI homes. Do not copy OAuth credentials or bypass this cloud environment's read-only home to force inference.

## Token efficiency (E1)
Use deterministic, bounded prompt projections rather than an extra paid summarizer call. Preserve task specifications and acceptance criteria, retain the latest failed command and recent exchanges, and allow small paged file reads. Keep full transcripts and executable evidence for durable recovery; excerpts carry byte counts and hashes. Pause before model calls when essential worker context cannot fit. Role output caps and budget reservations reflect the tools actually sent by each role.

Pin response replay to the canonical durable dialogue and model, independent of the transmitted summary. Use the existing fingerprint encoding so pre-compaction worker ledgers remain recoverable. Recover and charge an already-paid response before reserving a new call; exhausted budgets still stop subsequent requests. Report message-byte reductions separately from provider token usage and configured-price cost estimates. Synthetic mock savings do not establish live model quality or billing reductions.

## Initial architecture
Use the specified TypeScript/pnpm stack and a serial state machine first; alternatives were a heavy framework or immediate parallel execution. Explicit phases and serial verification are easier to inspect and recover. The GOAL.md placeholder is not a real objective; refuse planning until replaced. Cloud cache paths are local setup only.

## Attempt isolation
Use serial task worktrees early to preserve rejected changes without stashing or deleting user files. Failed worktrees remain under .relay/worktrees for inspection. Parallel scheduling remains M6.

## Crash recovery
Publish a checkpoint containing the plan snapshot before updating derived plan/Markdown; replay its transaction on restart. Persist a model response before tools, and cursor after each tool. File writes replay idempotently; patch detects already-applied content. Restricted test commands may be repeated after a crash: exactly-once arbitrary shell side effects are not promised. Git commit/merge are reconciled against task branch ancestry.

## Provider budgets
Use native HTTPS protocols rather than SDKs. Role models and per-million token rates are configurable; default rates are conservative examples and must match the selected model before live use. Reserve requests conservatively with UTF-8 input bytes and cap output. Meter observed usage durably. Estimated costs are not a guarantee about remote billing, cached-token discounts, reasoning tokens or network failures charged by the provider. Preserve charged worker responses across budget stops.

## Parallel coordination
Use bounded batches of dependency-ready tasks rather than a continuously refilled worker queue. Worker attempt worktrees remain isolated; integration is serial and checks the combined tree. Journal plan and usage before publishing derived memory. Preserve failed branches; explicit revert commits repair regressions. Pin each independently verified worker SHA/tree, merge that SHA, and check the final checkout remains the pinned integration artifact. Reconcile child checkpoints and model-response ledgers before granting resumed budgets. Local rollback cleanup must finish even when budgets are exhausted. Answers and replans acquire the coordinator lock rather than racing a running plan.

## Evaluation and scheduled execution
Use deterministic mock fixtures for pipeline regression and separate immutable scoring oracles for behavior; report mock scores as simulated rather than model capability. Optional live evaluations use explicit configuration and per-fixture caps. Scheduled execution is disabled by default, runs serially on a persistent automation branch, uses non-forced pushes and opens a review PR. Completed task boundaries persist through that branch. Interrupted runner worktrees are exported for manual inspection, not silently reconstructed from an incomplete plan on a fresh runner. Automatic cross-runner recovery remains a documented limitation.

## E3 Trace lookup
Index the existing SQLite ledger rather than maintaining a second cache. Model replay keeps the first matching run, task (including a null planner task), and key, then verifies the fingerprint. Unreadable JSON must not silently turn a paid call into a cache miss. A scoped partial index streams failed-call receipts for reconciliation. Reports query the last 200 rows in reverse insertion order and reverse those rows in memory. The full task trace and JSONL mirror remain unchanged.

## E4 Authoritative read model
Prefer the parallel journal or serial checkpoint over stale projections for operational progress. JSON status reports persisted state, not inferred process liveness, and opt-in completion gating retains legacy success semantics for callers. Task-specific trace cursors use event IDs, not mutable row offsets. Automatic mode defers parallel cap enforcement to the coordinator because its budget gate first reconciles receipts and repairs pending interrupted integration.

## E5 Verification receipts
Record start/terminal snapshots and a separate commit link in the existing trace ledger, not a second source of truth. An interrupted process leaves an unknown start snapshot, not fake failures or successes. Attempt results pin the tree after worktree checks; combined integration checks have their own receipt. Serial promotion merges the verified SHA rather than resolving a potentially changed branch. A locally recorded receipt isn't a signed release attestation or a statement about the subsequently edited checkout.

## E6 Incremental parallel history
In the coordinator ledger, key a cursor by parent run, task, and worker attempt; store the source event UUID, not the child's mutable SQLite row offset. Advance it in the same SQLite transaction as the parent event. Migrate a provably contiguous legacy prefix; refuse to guess if it contains a gap or a saved cursor is missing from its original worker. Keep receipt payloads and usage semantics unchanged. JSONL is a best-effort mirror after SQLite commit, not a recovery log.

## E7 Static preflight
Separate persisted progress, read-only preflight, and live CLI authentication checks. Inspect Git with optional locks and fsmonitor disabled; skip the dirt check when filters are configured. Reuse the runtime command allowlist and path validation without executing a command. Diagnose known blockers instead of editing recovery state, acquiring a lock, or inferring successful future execution.

## E8 Filter-safe Git inspection
Hosted tests exposed inherited filter configuration: even a clean fixture could yield unknown dirt. Under filters, inspect staged and untracked paths through Git metadata only and do not count unstaged tracked changes as clean. Preserve the fallback warning and block on definite changes. Disable lazy Git fetches for static inspection. Validate the full operator path with an interrupted local mock run, not by enabling live agents.

## E9 Recover worktree setup

Finish missing dependency-link setup for an existing attempt only after validating its Git worktree and branch. Never replace any existing entry, including a dangling symlink. A directory-only Git ignore pattern need not ignore the link itself: exclude only the untracked top-level symlink in Relay's attempt layout whose target is the parent checkout's `node_modules`. Keep staged and tracked entries visible. Do not install packages or broaden the command/verification policy on resume.

An existing path is an attempt only when its canonical location, Git top-level directory, shared common directory, branch, and parent worktree registration agree. Do not reuse a standalone or moved checkout, or create attempts through symlinked metadata directories. A lookalike dependency link of uncertain ownership remains visible in dirty checks and is not staged by Relay.
