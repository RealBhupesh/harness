import { expect, test } from 'vitest';
import { spawnSync, execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { Git } from '../src/git.js';
import { Memory } from '../src/memory.js';
import { PlanSchema } from '../src/schema.js';
import { fixture, plan } from './helpers.js';
import { RunLock } from '../src/lock.js';
for (const phase of [
  'SELECT',
  'PREPARE_CONTEXT',
  'EXECUTE',
  'VERIFY',
  'COMMIT',
  'REFLECT',
  'merged',
  'tool',
]) {
  test(`actual SIGKILL at ${phase} resumes to exactly one task commit`, () => {
    const root = fixture(),
      memory = new Memory(root);
    memory.savePlan(PlanSchema.parse(plan));
    memory.write(
      'mock.json',
      JSON.stringify([
        {
          content: '',
          toolCalls: [
            {
              name: 'write',
              args: { path: 'hello.txt', content: 'Hello Relay' },
            },
          ],
        },
        { content: 'done' },
        {
          content: JSON.stringify({
            criteria: [{ id: 'A1', passed: true, evidence: 'Greeting exists' }],
            summary: 'Verified',
          }),
        },
      ]),
    );
    const args = [
      '--import',
      import.meta.resolve('tsx'),
      resolve('tests/crash-child.mjs'),
      root,
      phase,
    ];
    const killed = spawnSync(process.execPath, args, { encoding: 'utf8' });
    expect(killed.signal, killed.stderr).toBe('SIGKILL');
    const resumed = spawnSync(process.execPath, args, { encoding: 'utf8' });
    expect(resumed.status, resumed.stderr + resumed.stdout).toBe(0);
    expect(memory.loadPlan().milestones[0]?.tasks[0]?.status).toBe('done');
    expect(
      execFileSync('git', ['rev-list', '--count', 'HEAD'], {
        cwd: root,
        encoding: 'utf8',
      }).trim(),
    ).toBe('2');
  });
}
test('resuming after worktree creation finishes local dependency setup before verification', () => {
  const root = fixture();
  const git = new Git(root);
  appendFileSync(join(root, '.gitignore'), 'node_modules/\n');
  writeFileSync(
    join(root, 'verify.cjs'),
    "const assert = require('node:assert/strict');" +
      "assert.equal(require('./node_modules/fixture.cjs'), 'dependency');" +
      "assert.equal(require('node:fs').readFileSync('hello.txt', 'utf8'), 'Hello Relay');",
  );
  git.run(['add', '.gitignore', 'verify.cjs']);
  git.run(['commit', '-m', 'seed local verification']);
  mkdirSync(join(root, 'node_modules'));
  writeFileSync(
    join(root, 'node_modules', 'fixture.cjs'),
    "module.exports = 'dependency';",
  );
  const memory = new Memory(root);
  memory.savePlan(PlanSchema.parse(plan));
  memory.write(
    'config.json',
    JSON.stringify({
      provider: 'mock',
      maxAttempts: 1,
      verificationCommands: [['node', '--test', 'verify.cjs']],
    }),
  );
  memory.write(
    'mock.json',
    JSON.stringify([
      {
        content: '',
        toolCalls: [
          {
            name: 'write',
            args: { path: 'hello.txt', content: 'Hello Relay' },
          },
        ],
      },
      { content: 'done' },
      {
        content: JSON.stringify({
          criteria: [{ id: 'A1', passed: true, evidence: 'Greeting exists' }],
          summary: 'Verified',
        }),
      },
    ]),
  );
  const before = git.run(['rev-parse', 'HEAD']);
  const flags = ['--import', import.meta.resolve('tsx')];
  const killed = spawnSync(
    process.execPath,
    [...flags, resolve('tests/crash-child.mjs'), root, 'worktree-added'],
    { encoding: 'utf8' },
  );
  expect(killed.signal, killed.stderr).toBe('SIGKILL');
  expect(memory.checkpoint()?.phase).toBe('PREPARE_CONTEXT');
  const attempt = git.worktree(memory.checkpoint()!.branch!);
  expect(existsSync(attempt)).toBe(true);
  expect(existsSync(join(attempt, 'node_modules'))).toBe(false);
  expect(git.run(['rev-parse', 'HEAD'])).toBe(before);

  const resumed = spawnSync(
    process.execPath,
    [...flags, resolve('src/cli.ts'), 'resume', '--max-tasks', '1'],
    { cwd: root, encoding: 'utf8' },
  );
  expect(resumed.status, resumed.stderr).toBe(0);
  const finalTask = memory.loadPlan().milestones[0]!.tasks[0]!;
  expect(finalTask.status, finalTask.notes.join('\n')).toBe('done');
  expect(finalTask.attempts).toBe(1);
  expect(readlinkSync(join(attempt, 'node_modules'))).toBe(
    join(root, 'node_modules'),
  );
  expect(readFileSync(join(root, 'node_modules', 'fixture.cjs'), 'utf8')).toBe(
    "module.exports = 'dependency';",
  );
  expect(
    git.run(['ls-tree', '--name-only', 'HEAD', '--', 'node_modules']),
  ).toBe('');
  expect(new Git(attempt).changes()).toEqual([]);
  expect(git.run(['rev-list', '--count', before + '..HEAD'])).toBe('1');
});
test.each(['directory', 'dangling link'])(
  'preparing an existing attempt preserves its node_modules %s',
  (existing) => {
    const root = fixture();
    const git = new Git(root);
    const branch = 'relay/existing-attempt';
    const base = git.run(['rev-parse', 'HEAD']);
    const attempt = git.prepare(branch, base);
    mkdirSync(join(root, 'node_modules'));
    const modules = join(attempt, 'node_modules');
    const marker = join(modules, 'fixture.txt');
    const absentTarget = join(root, 'not-installed');
    if (existing === 'directory') {
      mkdirSync(modules);
      writeFileSync(marker, 'attempt-specific installation');
    } else {
      symlinkSync(absentTarget, modules, 'dir');
    }
    expect(git.prepare(branch, base)).toBe(attempt);
    if (existing === 'directory')
      expect(readFileSync(marker, 'utf8')).toBe(
        'attempt-specific installation',
      );
    else expect(readlinkSync(modules)).toBe(absentTarget);
  },
);
test('an unrelated checkout at the expected attempt path receives no dependency link', () => {
  const root = fixture();
  const git = new Git(root);
  const branch = 'relay/foreign-attempt';
  const attempt = git.worktree(branch);
  mkdirSync(attempt, { recursive: true });
  execFileSync('git', ['init', '-b', branch, attempt]);
  const foreign = new Git(attempt);
  foreign.run(['config', 'user.name', 'Local test']);
  foreign.run(['config', 'user.email', 'local-test@example.test']);
  writeFileSync(join(attempt, 'owned.txt'), 'foreign checkout');
  foreign.run(['add', 'owned.txt']);
  foreign.run(['commit', '-m', 'foreign fixture']);
  const foreignHead = foreign.run(['rev-parse', 'HEAD']);
  mkdirSync(join(root, 'node_modules'));

  expect(() => git.prepare(branch, git.run(['rev-parse', 'HEAD']))).toThrow(
    'not a registered linked worktree',
  );
  expect(existsSync(join(attempt, 'node_modules'))).toBe(false);
  expect(foreign.run(['rev-parse', 'HEAD'])).toBe(foreignHead);
  expect(foreign.changes()).toEqual([]);
  expect(readFileSync(join(attempt, 'owned.txt'), 'utf8')).toBe(
    'foreign checkout',
  );

  // A directory layout and matching link target do not establish ownership.
  symlinkSync(join(root, 'node_modules'), join(attempt, 'node_modules'), 'dir');
  expect(foreign.changes()).toContain('?? node_modules');
  expect(() => foreign.diff()).toThrow(
    'Cannot verify Relay dependency link ownership',
  );
  expect(foreign.run(['diff', '--cached', '--name-only'])).toBe('');
});
test('a moved checkout sharing the Git common directory is not a registered attempt', () => {
  const root = fixture();
  const git = new Git(root);
  const attempt = git.prepare(
    'relay/registered',
    git.run(['rev-parse', 'HEAD']),
  );
  const moved = join(dirname(attempt), 'unregistered');
  renameSync(attempt, moved);
  const candidate = new Git(moved);
  expect(
    candidate.run(['rev-parse', '--path-format=absolute', '--git-common-dir']),
  ).toBe(git.run(['rev-parse', '--path-format=absolute', '--git-common-dir']));
  mkdirSync(join(root, 'node_modules'));
  symlinkSync(join(root, 'node_modules'), join(moved, 'node_modules'), 'dir');

  expect(candidate.changes()).toContain('?? node_modules');
  expect(() => candidate.diff()).toThrow(
    'Cannot verify Relay dependency link ownership',
  );
  expect(candidate.run(['diff', '--cached', '--name-only'])).toBe('');
});
test('prepare does not create a worktree through a symlinked worktree directory', () => {
  const root = fixture(),
    target = fixture();
  const git = new Git(root);
  new Memory(root);
  symlinkSync(target, join(root, '.relay', 'worktrees'), 'dir');
  const branch = 'relay/escaped-worktree';

  expect(() => git.prepare(branch, git.run(['rev-parse', 'HEAD']))).toThrow(
    'Attempt worktree location must not pass through a symlink',
  );
  expect(existsSync(join(target, 'relay-escaped-worktree'))).toBe(false);
});
test('a pre-staged dependency-looking link is still visible to Git inspection', () => {
  const root = fixture();
  const git = new Git(root);
  const base = git.run(['rev-parse', 'HEAD']);
  const attempt = git.prepare('relay/staged-dependency', base);
  mkdirSync(join(root, 'node_modules'));
  symlinkSync(join(root, 'node_modules'), join(attempt, 'node_modules'), 'dir');
  const attemptGit = new Git(attempt);
  expect(attemptGit.changes()).toEqual([]);
  attemptGit.run(['add', '--force', '--', 'node_modules']);
  expect(attemptGit.changes()).toContain('A  node_modules');
  expect(attemptGit.diff()).toContain('new file mode 120000');
  expect(git.run(['rev-parse', 'HEAD'])).toBe(base);
});
test('an active run lock prevents a second orchestrator from modifying checkpoints', () => {
  const memory = new Memory(fixture());
  const first = new RunLock(memory.dir);
  const release = first.acquire();
  expect(() => new RunLock(memory.dir).acquire()).toThrow('already running');
  release();
  const unlock = new RunLock(memory.dir).acquire();
  unlock();
});
test('a budget stop preserves the worker response and resumes after a cap increase', async () => {
  const root = fixture(),
    memory = new Memory(root);
  memory.savePlan(PlanSchema.parse(plan));
  const responses = [
    {
      content: '',
      toolCalls: [
        {
          name: 'write' as const,
          args: { path: 'hello.txt', content: 'Hello Relay' },
        },
      ],
      usage: { tokens: 5, cost: 1 },
    },
    { content: 'done' },
    {
      content: JSON.stringify({
        criteria: [{ id: 'A1', passed: true, evidence: 'Greeting exists' }],
        summary: 'Verified',
      }),
    },
  ];
  const { MockProvider } = await import('../src/provider.js');
  const { Orchestrator } = await import('../src/orchestrator.js');
  const { defaultConfig } = await import('../src/schema.js');
  expect(
    (
      await new Orchestrator(
        root,
        { ...defaultConfig(), maxCost: 1 },
        new MockProvider(responses),
      ).run()
    ).reason,
  ).toContain('cap');
  expect(memory.checkpoint()?.pendingTools).toHaveLength(1);
  expect(
    (
      await new Orchestrator(
        root,
        { ...defaultConfig(), maxCost: 2 },
        new MockProvider(responses),
      ).run()
    ).completed,
  ).toBe(1);
});
for (const [initial, oldText, newText, expected] of [
  ['a', 'a', 'ab', 'ab'],
  ['keep REMOVE', 'REMOVE', '', 'keep '],
]) {
  test(`SIGKILL after patch safely reconciles ${JSON.stringify(oldText)} -> ${JSON.stringify(newText)}`, async () => {
    const { writeFileSync, readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const root = fixture(),
      memory = new Memory(root);
    writeFileSync(join(root, 'hello.txt'), initial!);
    execFileSync('git', ['add', '.'], { cwd: root });
    execFileSync('git', ['commit', '-m', 'seed'], { cwd: root });
    const p = PlanSchema.parse(plan);
    p.milestones[0]!.tasks[0]!.acceptance = [
      {
        id: 'A1',
        description: 'Patched artifact',
        kind: 'fileContains',
        path: 'hello.txt',
        text: expected!.trim(),
      },
    ];
    memory.savePlan(p);
    memory.write(
      'mock.json',
      JSON.stringify([
        {
          content: '',
          toolCalls: [
            { name: 'patch', args: { path: 'hello.txt', oldText, newText } },
          ],
        },
        { content: 'done' },
        {
          content: JSON.stringify({
            criteria: [{ id: 'A1', passed: true, evidence: 'Patch checked' }],
            summary: 'Verified',
          }),
        },
      ]),
    );
    const args = [
      '--import',
      import.meta.resolve('tsx'),
      resolve('tests/crash-child.mjs'),
      root,
      'patch',
    ];
    expect(spawnSync(process.execPath, args).signal).toBe('SIGKILL');
    const resumed = spawnSync(process.execPath, args, { encoding: 'utf8' });
    expect(resumed.status, resumed.stderr).toBe(0);
    expect(memory.loadPlan().milestones[0]?.tasks[0]?.status).toBe('done');
    expect(readFileSync(join(root, 'hello.txt'), 'utf8')).toBe(expected);
  });
}
test('SIGKILL after verifier response recovers durable response and accounts its cost once', async () => {
  const root = fixture(),
    memory = new Memory(root);
  memory.savePlan(PlanSchema.parse(plan));
  memory.write(
    'mock.json',
    JSON.stringify([
      {
        content: '',
        toolCalls: [
          {
            name: 'write',
            args: { path: 'hello.txt', content: 'Hello Relay' },
          },
        ],
      },
      { content: 'done' },
      {
        content: JSON.stringify({
          criteria: [{ id: 'A1', passed: true, evidence: 'Greeting exists' }],
          summary: 'Verified',
        }),
        usage: { tokens: 10, cost: 1 },
      },
    ]),
  );
  const args = [
    '--import',
    import.meta.resolve('tsx'),
    resolve('tests/crash-child.mjs'),
    root,
    'verifier',
  ];
  expect(spawnSync(process.execPath, args).signal).toBe('SIGKILL');
  const resumed = spawnSync(process.execPath, args, { encoding: 'utf8' });
  expect(resumed.status, resumed.stderr).toBe(0);
  expect(memory.loadPlan().milestones[0]?.tasks[0]?.status).toBe('done');
  expect(memory.checkpoint()?.usage.cost).toBe(1);
  const { TraceStore } = await import('../src/trace.js');
  const store = new TraceStore(memory.dir);
  expect(
    store
      .events('T1')
      .filter(
        (e) =>
          e.kind === 'llm' &&
          (JSON.parse(e.payload) as { role: string }).role === 'verifier',
      ),
  ).toHaveLength(1);
  store.close();
});
test('a patch changed after a recorded verifier response cannot inherit stale approval', async () => {
  const { writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const root = fixture(),
    memory = new Memory(root);
  memory.savePlan(PlanSchema.parse(plan));
  memory.write(
    'mock.json',
    JSON.stringify([
      {
        content: '',
        toolCalls: [
          {
            name: 'write',
            args: { path: 'hello.txt', content: 'Hello Relay' },
          },
        ],
      },
      { content: 'done' },
      {
        content: JSON.stringify({
          criteria: [{ id: 'A1', passed: true, evidence: 'Greeting checked' }],
          summary: 'Verified',
        }),
      },
    ]),
  );
  const args = [
    '--import',
    import.meta.resolve('tsx'),
    resolve('tests/crash-child.mjs'),
    root,
    'verifier',
  ];
  expect(spawnSync(process.execPath, args).signal).toBe('SIGKILL');
  writeFileSync(
    join(new Git(root).worktree(memory.checkpoint()!.branch!), 'hello.txt'),
    'Hello Relay UNREVIEWED_CHANGE',
  );
  const { MockProvider } = await import('../src/provider.js');
  const { Orchestrator } = await import('../src/orchestrator.js');
  const { defaultConfig } = await import('../src/schema.js');
  await new Orchestrator(
    root,
    { ...defaultConfig(), maxAttempts: 1 },
    new MockProvider(JSON.parse(memory.read('mock.json'))),
  ).run();
  expect(memory.loadPlan().milestones[0]?.tasks[0]?.status).toBe('blocked');
  expect(new Git(root).run(['rev-list', '--count', 'HEAD'])).toBe('1');
});
