import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, test } from 'vitest';
import { fixture, plan } from './helpers.js';
import { Memory } from '../src/memory.js';
import { CheckpointSchema, PlanSchema } from '../src/schema.js';
import { report, TraceStore } from '../src/trace.js';

const cli = (cwd: string, ...args: string[]) =>
  spawnSync(
    process.execPath,
    ['--import', import.meta.resolve('tsx'), resolve('src/cli.ts'), ...args],
    { cwd, encoding: 'utf8' },
  );
const checkpoint = () =>
  CheckpointSchema.parse({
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

test('uninitialized status is read-only and the strict gate refuses completion', () => {
  const root = fixture();
  const result = cli(root, 'status', '--json', '--require-complete');
  expect(result.status, result.stderr).toBe(2);
  expect(JSON.parse(result.stdout)).toMatchObject({
    schemaVersion: 1,
    state: 'unplanned',
    source: 'none',
  });
  expect(existsSync(join(root, '.relay'))).toBe(false);
});

test('status and report read authoritative parallel state over stale projections', () => {
  const memory = new Memory(fixture());
  const stale = PlanSchema.parse(plan);
  stale.milestones[0]!.tasks[0]!.status = 'done';
  memory.savePlan(stale);
  memory.saveCheckpoint({ ...checkpoint(), snapshotPlan: stale });
  memory.write('STATE.md', 'Stale markdown: all tasks complete');
  const current = PlanSchema.parse(plan);
  current.milestones[0]!.tasks[0]!.status = 'blocked';
  memory.write(
    'parallel.json',
    JSON.stringify({
      plan: current,
      checkpoint: { ...checkpoint(), usage: { tokens: 33, cost: 0.4 } },
    }),
  );
  const result = cli(memory.root, 'status', '--json', '--require-complete');
  expect(result.status, result.stderr).toBe(2);
  expect(JSON.parse(result.stdout)).toMatchObject({
    state: 'blocked',
    source: 'parallel',
    counts: { done: 0, blocked: 1 },
    usage: { tokens: 33, estimatedApiSpend: 0.4 },
  });
  const trace = new TraceStore(memory.dir);
  try {
    report(memory, trace);
    expect(memory.read('report.html')).toContain('0/1 tasks · 33 tokens');
  } finally {
    trace.close();
  }
});

test('serial completion gate waits for REFLECT to settle despite a done task', () => {
  const memory = new Memory(fixture());
  const snapshot = PlanSchema.parse(plan);
  snapshot.milestones[0]!.tasks[0]!.status = 'done';
  memory.savePlan(PlanSchema.parse(plan));
  memory.saveCheckpoint({
    ...checkpoint(),
    phase: 'REFLECT',
    taskId: 'T1',
    snapshotPlan: snapshot,
  });
  const active = cli(memory.root, 'status', '--json', '--require-complete');
  expect(active.status, active.stderr).toBe(2);
  expect(JSON.parse(active.stdout)).toMatchObject({
    state: 'active_checkpoint',
    source: 'checkpoint',
    activeTasks: ['T1'],
  });
  memory.saveCheckpoint({ ...checkpoint(), snapshotPlan: snapshot });
  const done = cli(memory.root, 'status', '--json', '--require-complete');
  expect(done.status, done.stderr).toBe(0);
  expect(JSON.parse(done.stdout)).toMatchObject({ state: 'complete' });
});

test('trace cursor advances without gaps across writes, stays task-scoped, and preserves legacy text', () => {
  const memory = new Memory(fixture());
  const write = (label: string, taskId = 'T1') => {
    const trace = new TraceStore(memory.dir);
    try {
      return trace.record('tool', { label }, { taskId, runId: 'r' });
    } finally {
      trace.close();
    }
  };
  const ids = [write('first'), write('other', 'T2'), write('second')];
  const read = (...args: string[]) => cli(memory.root, 'trace', 'T1', ...args);
  const a = read('--json', '--limit', '1');
  expect(a.status, a.stderr).toBe(0);
  expect(JSON.parse(a.stdout)).toMatchObject({
    schemaVersion: 1,
    hasMore: true,
    nextCursor: ids[0],
    events: [{ id: ids[0] }],
  });
  const third = write('third');
  const b = read('--json', '--after', ids[0]!, '--limit', '2');
  expect(b.status, b.stderr).toBe(0);
  expect(JSON.parse(b.stdout)).toMatchObject({
    hasMore: false,
    nextCursor: third,
    events: [{ id: ids[2] }, { id: third }],
  });
  const c = read('--json', '--after', third);
  expect(c.status, c.stderr).toBe(0);
  expect(JSON.parse(c.stdout)).toMatchObject({
    hasMore: false,
    nextCursor: third,
    events: [],
  });
  expect(read('--json', '--after', ids[1]!).stderr).toContain(
    'does not exist for this task',
  );
  expect(read('--json', '--limit', '1001').status).toBe(1);
  expect(read().stdout).toContain('tool {"label":"third"}');
});
