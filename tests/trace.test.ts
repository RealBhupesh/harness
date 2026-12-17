import { expect, test, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, plan } from './helpers.js';
import { Memory } from '../src/memory.js';
import { CheckpointSchema, PlanSchema, defaultConfig } from '../src/schema.js';
import { reconcileFailureUsage } from '../src/usage.js';
import { TraceStore, TracedProvider, report } from '../src/trace.js';
import { Orchestrator } from '../src/orchestrator.js';
import { MockProvider, type Request } from '../src/provider.js';
test('trace persistence survives restart, redacts keys and escapes report markup', () => {
  const root = fixture(),
    memory = new Memory(root);
  const p = PlanSchema.parse(plan);
  p.objective = '<script>alert(1)</script>';
  memory.savePlan(p);
  const store = new TraceStore(memory.dir);
  store.record(
    'llm',
    { text: 'sk-abcdefghijklmnopqrstuvwxyz12345' },
    { runId: 'r', taskId: 'T1' },
  );
  store.close();
  const reopened = new TraceStore(memory.dir);
  expect(reopened.events('T1')).toHaveLength(1);
  expect(readFileSync(join(memory.dir, 'traces.jsonl'), 'utf8')).not.toContain(
    'sk-abcdefghijklmnopqrstuvwxyz12345',
  );
  report(memory, reopened);
  const html = memory.read('report.html');
  expect(html).not.toContain('<script>');
  expect(html).toContain('&lt;script&gt;');
  reopened.close();
});
test('a real mock run records LLM, tool and phase events in SQLite and JSONL', async () => {
  const memory = new Memory(fixture());
  memory.savePlan(PlanSchema.parse(plan));
  const provider = new MockProvider([
    {
      content: '',
      toolCalls: [
        { name: 'write', args: { path: 'hello.txt', content: 'Hello Relay' } },
      ],
    },
    { content: 'done' },
    {
      content: JSON.stringify({
        criteria: [{ id: 'A1', passed: true, evidence: 'Greeting checked' }],
        summary: 'Verified',
      }),
    },
  ]);
  await new Orchestrator(memory.root, defaultConfig(), provider).run();
  const store = new TraceStore(memory.dir);
  const events = store.events('T1');
  expect(events.some((e) => e.kind === 'llm')).toBe(true);
  expect(events.some((e) => e.kind === 'tool')).toBe(true);
  expect(events.some((e) => e.kind === 'transition')).toBe(true);
  expect(memory.read('report.html')).toContain('100%');
  store.close();
});
test('trace metadata symlinks cannot redirect writes outside the repository', async () => {
  const { symlinkSync, writeFileSync } = await import('node:fs');
  for (const name of ['traces.jsonl', 'traces.sqlite']) {
    const memory = new Memory(fixture()),
      outside = join(fixture(), 'outside.txt');
    writeFileSync(outside, 'untouched');
    symlinkSync(outside, join(memory.dir, name));
    expect(() => new TraceStore(memory.dir)).toThrow('Metadata');
    expect(readFileSync(outside, 'utf8')).toBe('untouched');
  }
});

test('a legacy ledger replays only the first matching run, task and call, including null planner scope', async () => {
  const memory = new Memory(fixture());
  const original = new TraceStore(memory.dir);
  const request: Request = {
    role: 'planner',
    model: 'mock',
    callId: 'shared-key',
    messages: [],
  };
  const planner = { runId: 'r', taskId: null };
  const task = { runId: 'r', taskId: 'T1' };
  try {
    await new TracedProvider(
      new MockProvider([{ content: 'worker answer' }]),
      original,
      () => task,
    ).complete({ ...request, role: 'worker' });
    // Simulate the pre-index schema and two owners of the same call key.
    original.db.exec('DROP INDEX IF EXISTS events_replay');
    original.record(
      'llm',
      { key: request.callId },
      { ...planner, runId: 'older' },
    );
  } finally {
    original.close();
  }
  const store = new TraceStore(memory.dir);
  try {
    const oldWorker = new TracedProvider(
      new MockProvider([]),
      store,
      () => task,
    );
    expect(oldWorker.recover({ ...request, role: 'worker' })?.content).toBe(
      'worker answer',
    );
    const mock = new MockProvider([{ content: 'planner answer' }]);
    const provider = new TracedProvider(mock, store, () => planner);
    expect(provider.recover(request)).toBeUndefined();
    const first = await provider.complete(request);
    store.record(
      'llm',
      { key: request.callId, fingerprint: 'different' },
      planner,
    );
    mock.position = 0;
    expect(provider.recover(request)).toEqual(first);
    expect(mock.position).toBe(1);
    expect(() => provider.recover({ ...request, model: 'changed' })).toThrow(
      'does not match',
    );
    expect(
      store
        .events()
        .filter((e) => e.kind === 'llm_recovered' && e.taskId === null),
    ).toHaveLength(1);
  } finally {
    store.close();
  }
});

test('resume bills failures across tasks and planning in this run only, exactly once', () => {
  const store = new TraceStore(new Memory(fixture()).dir);
  try {
    const cp = CheckpointSchema.parse({
      phase: 'SELECT',
      taskId: null,
      baseBranch: null,
      branch: null,
      baseSha: null,
      runId: 'r',
      completed: 0,
      messages: [],
      steps: 0,
      taskStarted: 0,
      stopReason: null,
    });
    const charge = { usage: { tokens: 40, cost: 0.25 } };
    const context = { runId: cp.runId, taskId: 'T1' };
    const worker = store.record('llm_error', charge, context);
    const planner = store.record('llm_error', charge, {
      ...context,
      taskId: null,
    });
    store.record('llm_error', charge, { ...context, runId: 'unrelated' });
    store.record('llm_error', { message: 'no usage' }, context);
    store.record('tool', charge, context);
    const history = vi.spyOn(store, 'events');
    reconcileFailureUsage(cp, store);
    reconcileFailureUsage(cp, store);
    expect(history).not.toHaveBeenCalled();
    expect(cp.usage).toEqual({ tokens: 80, cost: 0.5 });
    expect(cp.chargedFailureEvents).toEqual([worker, planner]);
  } finally {
    store.close();
  }
});

test('an unreadable receipt blocks another paid call in its scope, not unrelated tasks', async () => {
  const memory = new Memory(fixture());
  const store = new TraceStore(memory.dir);
  const context = { runId: 'r', taskId: 'T1' };
  try {
    store.db
      .prepare('INSERT INTO events VALUES (?,?,?,?,?,?)')
      .run('corrupt', 'time', 'r', 'T1', 'llm', '{truncated');
    const mock = new MockProvider([{ content: 'must not run' }]);
    const provider = new TracedProvider(mock, store, () => context);
    const request: Request = { role: 'worker', model: 'mock', messages: [] };
    await expect(provider.complete(request)).rejects.toThrow(SyntaxError);
    expect(mock.position).toBe(0);
    expect(
      new TracedProvider(mock, store, () => ({
        ...context,
        taskId: 'T2',
      })).recover(request),
    ).toBeUndefined();
  } finally {
    store.close();
  }
});

test('a missing receipt uses the full replay index, not a linear task history scan', () => {
  const store = new TraceStore(new Memory(fixture()).dir);
  try {
    const prepared = vi.spyOn(store.db, 'prepare');
    const context = { runId: 'r', taskId: 'T1' };
    expect(store.replay(context, 'missing')).toBeUndefined();
    const sql = prepared.mock.calls[0]![0];
    const plan = store.db
      .prepare('EXPLAIN QUERY PLAN ' + sql)
      .all(context.runId, context.taskId, 'missing');
    expect(plan).toContainEqual(
      expect.objectContaining({
        detail: expect.stringMatching(
          /SEARCH events USING INDEX events_replay .*<expr>=/,
        ),
      }),
    );
  } finally {
    store.close();
  }
});

test('the report reads just the last 200 events in insertion order without truncating history', () => {
  const memory = new Memory(fixture());
  memory.savePlan(PlanSchema.parse(plan));
  const store = new TraceStore(memory.dir);
  try {
    store.db.transaction(() => {
      for (let i = 1; i <= 205; i++)
        store.record(
          'tool',
          { text: 'item-' + i + '!' },
          { runId: 'r', taskId: i % 2 ? 'T1' : 'T2' },
        );
    })();
    const history = vi.spyOn(store, 'events');
    report(memory, store);
    expect(history).not.toHaveBeenCalled();
    expect(memory.read('report.html').match(/item-\d+!/g)).toEqual(
      Array.from({ length: 200 }, (_, i) => 'item-' + (i + 6) + '!'),
    );
    expect(store.events()).toHaveLength(205);
  } finally {
    store.close();
  }
});
