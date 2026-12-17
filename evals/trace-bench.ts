import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { Memory } from '../src/memory.js';
import { MockProvider, type Request } from '../src/provider.js';
import { PlanSchema } from '../src/schema.js';
import { TraceStore, TracedProvider, report } from '../src/trace.js';

const samples = 15;
function medianMs(run: () => void) {
  for (let i = 0; i < 3; i++) run();
  const times = Array.from({ length: samples }, () => {
    const start = performance.now();
    run();
    return performance.now() - start;
  }).sort((a, b) => a - b);
  return Number(times[Math.floor(samples / 2)]!.toFixed(3));
}

async function measure(events: number) {
  const root = mkdtempSync(join(tmpdir(), 'relay-trace-bench-'));
  const memory = new Memory(root);
  const trace = new TraceStore(memory.dir);
  try {
    const context = { runId: 'bench', taskId: 'T1' };
    const request: Request = {
      role: 'worker',
      model: 'mock',
      messages: [],
      callId: 'last',
    };
    memory.savePlan(
      PlanSchema.parse({
        objective: 'Trace benchmark',
        milestones: [
          {
            id: 'M1',
            title: 'Benchmark',
            tasks: [
              {
                id: 'T1',
                title: 'Measure',
                description: 'Measure trace overhead',
                acceptance: [
                  {
                    id: 'A1',
                    kind: 'command',
                    description: 'Tests',
                    argv: ['node', '--test'],
                  },
                ],
                dependencies: [],
                size: 'S',
                status: 'todo',
                attempts: 0,
              },
            ],
          },
        ],
      }),
    );
    const padding = 'x'.repeat(1024);
    let cursor = '';
    trace.db.transaction(() => {
      for (let i = 0; i < events; i++) {
        const id =
          i % 5 === 0
            ? trace.record(
                'llm',
                {
                  key: 'earlier-' + i,
                  response: { content: padding },
                },
                context,
              )
            : trace.record('tool', { result: padding }, context);
        if (i === Math.floor(events / 2)) cursor = id;
      }
    })();
    const provider = new TracedProvider(
      new MockProvider([{ content: 'cached' }]),
      trace,
      () => context,
    );
    await provider.complete(request);
    const missing = { ...request, callId: 'missing' };
    const miss = medianMs(() =>
      assert.equal(provider.recover(missing), undefined),
    );
    const hit = medianMs(() =>
      assert.equal(provider.recover(request)?.content, 'cached'),
    );
    const html = medianMs(() => report(memory, trace));
    assert.equal(memory.read('report.html').match(/<details>/g)?.length, 200);
    const legacyPage = () => {
      const history = trace.events(context.taskId);
      const index = history.findIndex((e) => e.id === cursor);
      assert(index >= 0);
      return history.slice(index + 1, index + 101).map((e) => e.id);
    };
    const expected = legacyPage();
    const legacyPageMs = medianMs(() =>
      assert.deepEqual(legacyPage(), expected),
    );
    const indexedPageMs = medianMs(() => {
      const page = trace.page(context.taskId, { after: cursor, limit: 100 });
      assert.deepEqual(
        page.events.map((e) => e.id),
        expected,
      );
      assert.equal(page.hasMore, true);
    });
    return {
      seededEvents: events,
      miss,
      hit,
      html,
      legacyPageMs,
      indexedPageMs,
    };
  } finally {
    trace.close();
    rmSync(root, { recursive: true, force: true });
  }
}

console.log(
  JSON.stringify(
    {
      node: process.version,
      samples,
      medianMs: [await measure(1000), await measure(10000)],
    },
    null,
    2,
  ),
);
