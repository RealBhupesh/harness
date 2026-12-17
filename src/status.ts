import type { Memory } from './memory.js';
import { allTasks } from './schema.js';

export function status(memory: Memory) {
  const { source, plan, checkpoint } = memory.snapshot();
  const tasks = plan ? allTasks(plan) : [];
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const active = new Set(
    tasks
      .filter((task) => task.status === 'in_progress')
      .map((task) => task.id),
  );
  if (checkpoint?.taskId) active.add(checkpoint.taskId);
  const counts = { done: 0, blocked: 0, failed: 0, todo: 0, in_progress: 0 };
  for (const task of tasks) counts[task.status]++;
  const readyTasks = tasks
    .filter(
      (task) =>
        task.status === 'todo' &&
        task.dependencies.every((id) => byId.get(id)?.status === 'done'),
    )
    .sort((a, b) => b.priority - a.priority)
    .map((task) => task.id);
  // A task may be marked done while still in REFLECT. Do not clear the
  // completion gate until the authoritative checkpoint has settled.
  const state = !plan
    ? 'unplanned'
    : active.size
      ? 'active_checkpoint'
      : counts.done === tasks.length
        ? 'complete'
        : readyTasks.length
          ? 'ready'
          : 'blocked';
  return {
    schemaVersion: 1,
    source,
    state,
    objective: plan?.objective ?? null,
    runId: checkpoint?.runId ?? null,
    phase: checkpoint?.phase ?? null,
    stopReason: checkpoint?.stopReason ?? null,
    totalTasks: tasks.length,
    counts,
    activeTasks: [...active],
    readyTasks,
    usage: {
      tokens: checkpoint?.usage.tokens ?? 0,
      estimatedApiSpend: checkpoint?.usage.cost ?? 0,
    },
    tasks: tasks.map(
      ({ id, title, status, attempts, dependencies, notes }) => ({
        id,
        title,
        status,
        attempts,
        dependencies,
        note: notes.at(-1) ?? null,
      }),
    ),
  } as const;
}

export function statusText(result: ReturnType<typeof status>) {
  return [
    result.objective ??
      'No Relay plan yet. Run relay init, set GOAL.md, then run relay plan.',
    `${result.counts.done}/${result.totalTasks} done · ${result.state} · source: ${result.source}`,
    `Tokens: ${result.usage.tokens}; estimated API spend: $${result.usage.estimatedApiSpend.toFixed(4)}`,
    ...(result.activeTasks.length
      ? [`Active checkpoint: ${result.activeTasks.join(', ')}`]
      : []),
    ...(result.stopReason ? [`Last recorded stop: ${result.stopReason}`] : []),
    ...result.tasks
      .filter((task) => task.status === 'blocked' || task.status === 'failed')
      .map(
        (task) =>
          `${task.id} ${task.status}${task.note ? ': ' + task.note : ''}`,
      ),
  ].join('\n');
}
