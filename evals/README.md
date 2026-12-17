# Relay evaluations

## Trace benchmark

`pnpm bench:trace` creates two temporary ledgers. Each contains one task with a 1 KiB string per event (80% tool results, 20% model responses), followed by a known mock response. The benchmark checks a missing key, replays the known response including a durable recovery event, and writes an HTML report with the latest 200 events. It asserts the expected results. No provider credentials are needed.

Median milliseconds over 15 samples per operation after three warmups, on Node 24.24.0 and better-sqlite3 12.11.1. For the baseline, run the same benchmark file with `node --import tsx evals/trace-bench.ts` on `c23f073`.

| Seed events | Version  |   Miss |    Hit | Report |
| ----------: | :------- | -----: | -----: | -----: |
|       1,000 | Baseline |  2.647 |  3.824 |  3.126 |
|       1,000 | Indexed  |  0.035 |  0.806 |  3.754 |
|      10,000 | Baseline | 32.193 | 28.965 | 26.086 |
|      10,000 | Indexed  |  0.026 |  0.337 |  2.697 |

These are warm local timings, not a model speedup, token saving or end-to-end SLA. Writes and filesystem syncs vary: the small report was slightly slower in this sample. Setup and one-time indexing on first open are excluded. Indexes trade additional disk space and maintenance on writes for cheaper lookups. A query-plan test protects indexed lookup without baking wall-clock thresholds into CI.

E4 adds an apples-to-apples page comparison to the same command: loading a task's full history then slicing, versus fetching the identical 100 events by cursor. Both paths assert the event IDs match. With the same runtime and sampling, median latency was **1.751 → 0.261 ms** with 1,000 seeded events and **22.225 → 0.291 ms** with 10,000. These timings are for in-process retrieval, not CLI startup, terminal output or live inference.

## Parallel worker ledger benchmark

Run `pnpm bench:parallel-ledger`. It builds parent/worker ledgers with 1,000 and 10,000 already mirrored events, each with about 2 KiB of text. Five percent are model responses with known usage. It verifies counts and times importing zero or one new event, reconciling usage, and viewing a task with no verification receipts. The baseline used the unchanged eager E5 import and accounting logic with the same fixture. The post-change run uses the actual coordinator's new import and accounting functions.

Median milliseconds, 15 samples after three warmups, Node 24.24.0:

| Operation                         | 1,000 events, before → after | 10,000 events, before → after |
| --------------------------------- | ---------------------------: | ----------------------------: |
| Resume, no new worker events      |                7.391 → 0.058 |               101.929 → 0.094 |
| Resume, one new worker event      |                7.085 → 0.309 |               104.060 → 0.546 |
| Reconcile worker usage            |                2.069 → 0.578 |                31.264 → 2.889 |
| Read receipts on a task with none |                0.140 → 0.016 |                 8.512 → 0.015 |

First resume from pre-cursor history still requires a one-time prefix check. Its single observed sample at 10,000 events was 248.033 ms before and 196.961 ms after, separate from the warm medians. These are local operations, not overall agent, fresh full-import, model or network latency. Cold schema/index construction and fixture creation are outside the measured windows.

## Task scorecard

`pnpm eval` runs four isolated Git repositories: add a function while retaining an existing export, fix a failing addition test (the mock deliberately requires a second attempt), refactor a sum implementation without changing behavior, and a synthetic long-context task with repeated document reads before implementation. Each uses actual tool writes, test commands, independent verification and Git integration. A scoring oracle outside the worker checkout checks additional cases after integration. A separate negative guard claims success while leaving broken code and must be rejected.

The scorecard reports success rate, mean attempts per benchmark, false positives among approved tasks, estimated mean cost per benchmark, elapsed milliseconds and original/sent message bytes. `contextSaved` compares the full retained dialogue/evidence with the transmitted projection for the same calls. `estimatedMessageTokens` is sent message bytes divided by four, rounded up; this excludes tool definitions and provider envelopes and is not provider token usage. No approvals produce `null` for the false-positive rate. The negative guard is reported separately and always uses MockProvider. A mock regression or approved negative guard makes the command fail. Fixtures are removed after scoring; failure notes are included in output.

The deterministic mock run validates orchestration, not general model capability. Its expected baseline is 4/4 successes, 1.25 attempts/task, 0 observed false positives, and $0 simulated cost. The synthetic long-context fixture measured 95.6% fewer message bytes with compaction and duplicate-observation removal enabled (34,055 versus 772,518 bytes); the disabled comparison also passes and sends all 772,518 bytes. Mock usage is scripted; this is not an actual API token or billing reduction. Four examples do not establish production reliability. For an offline comparison with compaction disabled, import `scorecard` from `evals/run.ts` and pass `ConfigSchema.parse({context:{enabled:false}})`.

For optional live benchmarking, provide a non-secret JSON `RELAY_EVAL_CONFIG` containing `provider`, role `models`, correct per-million `prices`, and budget caps, then run `pnpm eval --live`. Config uses the same schema as `.relay/config.json`. Caps apply separately to each fixture; total possible spend is up to four fixture budgets. For `openai`/`anthropic`, supply the selected API key through the environment; calls incur API costs. For `codex-cli`/`claude-cli` or role routing, install the official CLIs and use existing subscription logins as described in [subscription setup](../docs/subscriptions.md); account quotas apply. Real calls are opt-in and live inference has not been validated in this environment. The live model chooses its own reads, so the long-context fixture does not guarantee the repeated mock sequence. Live failures remain measurements rather than being replaced with mock success.
