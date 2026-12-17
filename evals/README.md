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

## Task scorecard

`pnpm eval` runs four isolated Git repositories: add a function while retaining an existing export, fix a failing addition test (the mock deliberately requires a second attempt), refactor a sum implementation without changing behavior, and a synthetic long-context task with repeated document reads before implementation. Each uses actual tool writes, test commands, independent verification and Git integration. A scoring oracle outside the worker checkout checks additional cases after integration. A separate negative guard claims success while leaving broken code and must be rejected.

The scorecard reports success rate, mean attempts per benchmark, false positives among approved tasks, estimated mean cost per benchmark, elapsed milliseconds and original/sent message bytes. `contextSaved` compares the full retained dialogue/evidence with the transmitted projection for the same calls. `estimatedMessageTokens` is sent message bytes divided by four, rounded up; this excludes tool definitions and provider envelopes and is not provider token usage. No approvals produce `null` for the false-positive rate. The negative guard is reported separately and always uses MockProvider. A mock regression or approved negative guard makes the command fail. Fixtures are removed after scoring; failure notes are included in output.

The deterministic mock run validates orchestration, not general model capability. Its expected baseline is 4/4 successes, 1.25 attempts/task, 0 observed false positives, and $0 simulated cost. The synthetic long-context fixture measured 95.6% fewer message bytes with compaction and duplicate-observation removal enabled (34,055 versus 772,518 bytes); the disabled comparison also passes and sends all 772,518 bytes. Mock usage is scripted; this is not an actual API token or billing reduction. Four examples do not establish production reliability. For an offline comparison with compaction disabled, import `scorecard` from `evals/run.ts` and pass `ConfigSchema.parse({context:{enabled:false}})`.

For optional live benchmarking, provide a non-secret JSON `RELAY_EVAL_CONFIG` containing `provider`, role `models`, correct per-million `prices`, and budget caps, then run `pnpm eval --live`. Config uses the same schema as `.relay/config.json`. Caps apply separately to each fixture; total possible spend is up to four fixture budgets. For `openai`/`anthropic`, supply the selected API key through the environment; calls incur API costs. For `codex-cli`/`claude-cli` or role routing, install the official CLIs and use existing subscription logins as described in [subscription setup](../docs/subscriptions.md); account quotas apply. Real calls are opt-in and live inference has not been validated in this environment. The live model chooses its own reads, so the long-context fixture does not guarantee the repeated mock sequence. Live failures remain measurements rather than being replaced with mock success.
