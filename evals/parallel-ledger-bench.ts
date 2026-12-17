import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { readReceipts } from '../src/receipts.js';
import { TraceStore } from '../src/trace.js';
import { workerUsage } from '../src/worker-ledger.js';

const samples = 15;
const warmups = 3;
function medianMs(run: () => void, before = () => {}) {
  const times: number[] = [];
  for (let i = 0; i < samples + warmups; i++) {
    before();
    const start = performance.now();
    run();
    if (i >= warmups) times.push(performance.now() - start);
  }
  return Number(
    times.sort((a, b) => a - b)[Math.floor(samples / 2)]!.toFixed(3),
  );
}
function measure(events: number) {
  const root = mkdtempSync(join(tmpdir(), 'relay-worker-ledger-'));
  const store = (name: string) => {
    const dir = join(root, name);
    mkdirSync(dir);
    return new TraceStore(dir);
  };
  const child = store('child'),
    parent = store('parent');
  const taskId = 'T1',
    runId = 'bench-run';
  const syncWorkerTrace = () =>
    parent.copyWorkerEvents(child, runId, taskId, 'bench-worker-ref');
  const childContext = { taskId, runId: 'bench-worker' };
  const body = 'x'.repeat(2048);
  const sampleTool = () => child.record('tool', { result: body }, childContext);
  try {
    const writePair = (kind: string, payload: unknown) => {
      const id = child.record(kind, payload, childContext);
      // Use the on-disk format from a pre-cursor ledger.
      parent.record(
        kind,
        { sourceEvent: id, worker: childContext.runId, payload },
        { runId, taskId },
      );
    };
    parent.db.transaction(() =>
      child.db.transaction(() => {
        for (let i = 0; i < events; i++) {
          if (i % 20 === 0)
            writePair('llm', {
              key: 'call-' + i,
              response: { content: body, usage: { tokens: 12, cost: 0 } },
            });
          else writePair('tool', { result: body });
        }
      })(),
    )();
    const start = performance.now();
    assert.equal(syncWorkerTrace(), 0);
    const firstResume = Number((performance.now() - start).toFixed(3));
    const idleResume = medianMs(() => assert.equal(syncWorkerTrace(), 0));
    const oneEventResume = medianMs(
      () => assert.equal(syncWorkerTrace(), 1),
      () => {
        sampleTool();
      },
    );
    const usage = medianMs(() =>
      assert.deepEqual(workerUsage(child, taskId), {
        tokens: Math.ceil(events / 20) * 12,
        cost: 0,
      }),
    );
    const emptyReceipts = medianMs(() =>
      assert.equal(readReceipts(parent, taskId).receipts.length, 0),
    );
    return {
      seededEvents: events,
      firstResume,
      idleResume,
      oneEventResume,
      usage,
      emptyReceipts,
    };
  } finally {
    child.close();
    parent.close();
    rmSync(root, { recursive: true, force: true });
  }
}
console.log(
  JSON.stringify(
    {
      node: process.version,
      samples,
      medianMs: [measure(1000), measure(10000)],
    },
    null,
    2,
  ),
);
