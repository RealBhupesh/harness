import { expect, test, vi } from 'vitest';
import { Memory } from '../src/memory.js';
import { TraceStore } from '../src/trace.js';
import { workerUsage } from '../src/worker-ledger.js';
import { fixture } from './helpers.js';

function ledgers() {
  const parent = new TraceStore(new Memory(fixture()).dir);
  const child = new TraceStore(new Memory(fixture()).dir);
  const context = { runId: 'parent', taskId: 'T1' };
  const worker = { runId: 'child', taskId: 'T1' };
  const source = (n: number, taskId = 'T1') =>
    child.record('tool', { n }, { ...worker, taskId });
  const mirror = (id: string, n: number) =>
    parent.record(
      'tool',
      { sourceEvent: id, worker: worker.runId, payload: { n } },
      context,
    );
  const sync = () =>
    parent.copyWorkerEvents(child, context.runId, context.taskId, 'branch/T1');
  return { parent, child, sync, source, mirror };
}

test('incremental copy adopts a legacy prefix, streams the suffix and survives a reopen without duplicates', () => {
  const { parent, child, sync, source, mirror } = ledgers();
  try {
    const first = source(1);
    source(99, 'T2');
    const second = source(2);
    const third = source(3);
    mirror(first, 1);
    const broadParent = vi.spyOn(parent, 'events');
    const broadWorker = vi.spyOn(child, 'events');
    expect(sync()).toBe(2);
    expect(sync()).toBe(0);
    expect(broadParent).not.toHaveBeenCalled();
    expect(broadWorker).not.toHaveBeenCalled();
    expect(
      parent.events('T1').map((e) => JSON.parse(e.payload).sourceEvent),
    ).toEqual([first, second, third]);
    expect(parent.events('T2')).toHaveLength(0);
    const reopened = new TraceStore(parent.dir);
    try {
      const fourth = source(4);
      expect(
        reopened.copyWorkerEvents(child, 'parent', 'T1', 'branch/T1'),
      ).toBe(1);
      expect(
        reopened.events('T1').map((e) => JSON.parse(e.payload).sourceEvent),
      ).toEqual([first, second, third, fourth]);
    } finally {
      reopened.close();
    }
  } finally {
    parent.close();
    child.close();
  }
});

test('a missing original cursor or a gapped legacy mirror fails closed instead of duplicating traces', () => {
  const { parent, child, sync, source, mirror } = ledgers();
  try {
    const first = source(1);
    const second = source(2);
    mirror(second, 2);
    expect(sync).toThrow('Legacy worker trace has a gap');
    expect(parent.events()).toHaveLength(1);
    parent.db.prepare('DELETE FROM events').run();
    expect(sync()).toBe(2);
    child.db.prepare('DELETE FROM events WHERE id=?').run(second);
    expect(sync).toThrow('Worker trace cursor is missing');
    expect(
      parent.events().map((e) => JSON.parse(e.payload).sourceEvent),
    ).toEqual([first, second]);
  } finally {
    parent.close();
    child.close();
  }
});

test('usage reconciliation only streams billing events and preserves charged errors', () => {
  const { parent, child } = ledgers();
  try {
    const context = { taskId: 'T1', runId: 'worker' };
    child.record(
      'llm',
      { response: { content: 'ok', usage: { tokens: 10, cost: 0.125 } } },
      context,
    );
    child.record('llm_error', { usage: { tokens: 5, cost: 0.125 } }, context);
    child.record('llm_error', { message: 'not charged' }, context);
    child.record('tool', { usage: { tokens: 999, cost: 999 } }, context);
    child.record(
      'llm_error',
      { usage: { tokens: 999, cost: 999 } },
      { ...context, taskId: 'T2' },
    );
    const broad = vi.spyOn(child, 'events');
    expect(workerUsage(child, 'T1')).toEqual({ tokens: 15, cost: 0.25 });
    expect(broad).not.toHaveBeenCalled();
  } finally {
    parent.close();
    child.close();
  }
});
