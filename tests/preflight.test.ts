import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, test } from 'vitest';
import { Git } from '../src/git.js';
import { RunLock } from '../src/lock.js';
import { Memory } from '../src/memory.js';
import { CheckpointSchema, PlanSchema } from '../src/schema.js';
import { fixture, plan } from './helpers.js';

const cli = (cwd: string) =>
  spawnSync(
    process.execPath,
    [
      '--import',
      import.meta.resolve('tsx'),
      resolve('src/cli.ts'),
      'preflight',
      '--json',
    ],
    { cwd, encoding: 'utf8' },
  );

function project() {
  const root = fixture();
  const memory = new Memory(root);
  const git = new Git(root);
  memory.savePlan(PlanSchema.parse(plan));
  memory.write(
    'config.json',
    JSON.stringify({ verificationCommands: [['pnpm', 'test']] }),
  );
  memory.write('mock.json', JSON.stringify([{ content: 'script present' }]));
  return { root, memory, git };
}

test('uninitialized preflight gives a setup blocker without touching the worktree or index', () => {
  const root = fixture();
  const index = join(root, '.git/index');
  const before = readFileSync(index);
  const usesFilters = new Git(root)
    .run(['config', '--list', '--name-only', '--null'])
    .split('\0')
    .some((name) => name.startsWith('filter.'));
  const result = cli(root);
  expect(result.status, result.stderr).toBe(2);
  expect(JSON.parse(result.stdout)).toMatchObject({
    schemaVersion: 1,
    scope: 'static_only',
    result: 'blocked',
    checkout: {
      branch: 'main',
      dirty: usesFilters ? null : 0,
      operations: [],
      worktreeScan: usesFilters ? 'index_and_untracked' : 'root',
    },
    checks: expect.arrayContaining([
      expect.objectContaining({
        id: 'configuration',
        severity: 'blocker',
      }),
    ]),
  });
  expect(existsSync(join(root, '.relay'))).toBe(false);
  expect(readFileSync(index)).toEqual(before);
});

test('preflight previews a runnable plan without invoking a provider or configured project checks', () => {
  const { root, memory, git } = project();
  const sentinel = join(root, 'ran');
  writeFileSync(
    join(root, 'check.mjs'),
    "import {writeFileSync} from 'node:fs';writeFileSync('ran','yes');",
  );
  git.run(['add', 'check.mjs']);
  git.run(['commit', '-m', 'test: preflight inert sentinel']);
  memory.write(
    'config.json',
    JSON.stringify({
      provider: 'codex-cli',
      cli: { codex: { command: process.execPath, args: ['check.mjs'] } },
      verificationCommands: [['node', '--test', 'check.mjs']],
    }),
  );
  const before = readdirSync(memory.dir).sort();
  const result = cli(root);
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({
    result: 'ready_to_run',
    readyTasks: ['T1'],
    providers: {
      planner: 'codex-cli',
      worker: 'codex-cli',
      verifier: 'codex-cli',
    },
    checks: expect.arrayContaining([
      expect.objectContaining({
        id: 'provider_auth',
        severity: 'warning',
      }),
    ]),
  });
  expect(existsSync(sentinel)).toBe(false);
  expect(readdirSync(memory.dir).sort()).toEqual(before);
});

test('config and Git blockers are separated from runtime failures and lock is not acquired', () => {
  const { root, memory } = project();
  memory.write(
    'config.json',
    JSON.stringify({
      verificationCommands: [['pnpm', 'lint', 'disallowed-option']],
    }),
  );
  writeFileSync(join(root, 'dirty.txt'), 'user change');
  const release = new RunLock(memory.dir).acquire();
  try {
    const before = memory.read('run.lock');
    const result = cli(root);
    expect(result.status, result.stderr).toBe(2);
    expect(JSON.parse(result.stdout)).toMatchObject({
      checkout: { dirty: 1 },
      checks: expect.arrayContaining(
        ['worktree', 'run_lock', 'check_policy'].map((id) =>
          expect.objectContaining({ id, severity: 'blocker' }),
        ),
      ),
    });
    expect(memory.read('run.lock')).toBe(before);
    expect(readFileSync(join(root, 'dirty.txt'), 'utf8')).toBe('user change');
  } finally {
    release();
  }
});

test('preflight does not guess that a filter-configured worktree is clean', () => {
  const { root, git } = project();
  git.run(['config', 'filter.relay.clean', 'node skipped.mjs']);
  const result = cli(root);
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({
    checkout: { dirty: null },
    checks: expect.arrayContaining([
      expect.objectContaining({
        id: 'tracked_worktree',
        severity: 'warning',
      }),
    ]),
  });
});

test('filtered checkout still blocks staged and untracked edits without seeing unstaged tracked changes', () => {
  const { root, git } = project();
  const staged = join(root, 'staged.txt');
  const untracked = join(root, 'untracked.txt');
  writeFileSync(staged, 'staged work');
  git.run(['add', 'staged.txt']);
  writeFileSync(untracked, 'not staged');
  writeFileSync(join(root, 'GOAL.md'), 'unstaged tracked edit');
  git.run(['config', 'filter.relay.clean', 'node skipped.mjs']);
  const index = readFileSync(join(root, '.git/index'));
  const result = cli(root);
  expect(result.status, result.stderr).toBe(2);
  expect(JSON.parse(result.stdout)).toMatchObject({
    result: 'blocked',
    checkout: { dirty: 2, worktreeScan: 'index_and_untracked' },
    checks: expect.arrayContaining([
      expect.objectContaining({ id: 'worktree', severity: 'blocker' }),
      expect.objectContaining({ id: 'tracked_worktree', severity: 'warning' }),
    ]),
  });
  expect(readFileSync(join(root, '.git/index'))).toEqual(index);
  expect(readFileSync(staged, 'utf8')).toBe('staged work');
  expect(readFileSync(untracked, 'utf8')).toBe('not staged');
});

test('preflight distinguishes a missing active worktree from one not created yet', () => {
  const { root, memory, git } = project();
  const saved = memory.loadPlan();
  saved.milestones[0]!.tasks[0]!.status = 'in_progress';
  const cp = CheckpointSchema.parse({
    phase: 'PREPARE_CONTEXT',
    taskId: 'T1',
    baseBranch: 'main',
    branch: 'relay/T1/1-deadbeef',
    baseSha: git.run(['rev-parse', 'HEAD']),
    snapshotPlan: saved,
    runId: 'run',
    completed: 0,
    messages: [],
    steps: 0,
    taskStarted: 0,
    stopReason: null,
  });
  memory.saveCheckpoint(cp);
  const start = cli(root);
  expect(start.status, start.stderr).toBe(0);
  expect(JSON.parse(start.stdout)).toMatchObject({ result: 'ready_to_resume' });
  memory.saveCheckpoint({ ...cp, phase: 'VERIFY' });
  const before = memory.read('checkpoint.json');
  const missing = cli(root);
  expect(missing.status, missing.stderr).toBe(2);
  expect(JSON.parse(missing.stdout)).toMatchObject({
    result: 'blocked',
    checks: expect.arrayContaining([
      expect.objectContaining({
        id: 'recovery_worktree',
        severity: 'blocker',
      }),
    ]),
  });
  expect(memory.read('checkpoint.json')).toBe(before);
});

test('interrupted merge stays eligible for local cleanup after a cap, only on its original branch', () => {
  const { root, memory, git } = project();
  const saved = memory.loadPlan();
  saved.milestones[0]!.tasks[0]!.status = 'in_progress';
  const sha = git.run(['rev-parse', 'HEAD']);
  memory.write('config.json', JSON.stringify({ maxTokens: 10 }));
  memory.write(
    'parallel.json',
    JSON.stringify({
      plan: saved,
      width: 2,
      baseBranch: 'main',
      entries: [
        {
          taskId: 'T1',
          branch: 'relay/parallel/T1/fixture',
          baseSha: sha,
          stage: 'merging',
          accounted: { tokens: 10, cost: 0 },
          mergeBase: sha,
          mergeTree: git.run(['rev-parse', 'HEAD^{tree}']),
          mergeSha: null,
          failure: null,
        },
      ],
      checkpoint: CheckpointSchema.parse({
        phase: 'SELECT',
        taskId: null,
        baseBranch: null,
        branch: null,
        baseSha: null,
        runId: 'run',
        completed: 0,
        messages: [],
        steps: 0,
        taskStarted: 0,
        stopReason: null,
        usage: { tokens: 10, cost: 0 },
      }),
    }),
  );
  const original = cli(root);
  expect(original.status, original.stderr).toBe(0);
  expect(JSON.parse(original.stdout)).toMatchObject({
    result: 'cleanup_only',
    width: 2,
    activeTasks: ['T1'],
    source: 'parallel',
  });
  git.run(['checkout', '-b', 'other']);
  const wrong = cli(root);
  expect(wrong.status, wrong.stderr).toBe(2);
  expect(JSON.parse(wrong.stdout)).toMatchObject({
    result: 'blocked',
    expectedBranch: 'main',
    checks: expect.arrayContaining([
      expect.objectContaining({
        id: 'recovery_branch',
        severity: 'blocker',
      }),
    ]),
  });
  expect(git.run(['rev-parse', 'HEAD'])).toBe(sha);
});
