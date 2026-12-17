import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, test } from 'vitest';
import { fixture, plan } from './helpers.js';
import { Git } from '../src/git.js';
import { Memory } from '../src/memory.js';
import { PlanSchema } from '../src/schema.js';

const loader = ['--import', import.meta.resolve('tsx')];
const cli = (cwd: string, ...args: string[]) =>
  spawnSync(process.execPath, [...loader, resolve('src/cli.ts'), ...args], {
    cwd,
    encoding: 'utf8',
  });
function project() {
  const root = fixture();
  const memory = new Memory(root);
  const git = new Git(root);
  memory.savePlan(PlanSchema.parse(plan));
  memory.write(
    'config.json',
    JSON.stringify({ maxAttempts: 1, verificationCommands: [] }),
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
      { content: 'Everything passed, ready to ship.' },
      {
        content: JSON.stringify({
          summary: 'Greeting verified',
          criteria: [{ id: 'A1', passed: true, evidence: 'Checked greeting' }],
        }),
      },
    ]),
  );
  return { root, memory, git };
}

test('receipt records the exact verified tree and integrated commit after interrupted COMMIT', () => {
  const { root, git } = project();
  const killed = spawnSync(
    process.execPath,
    [...loader, resolve('tests/crash-child.mjs'), root, 'merged'],
    { encoding: 'utf8' },
  );
  expect(killed.signal, killed.stderr).toBe('SIGKILL');
  const half = cli(root, 'receipts', 'T1', '--json');
  expect(half.status, half.stderr).toBe(0);
  expect(JSON.parse(half.stdout).receipts).toMatchObject([
    {
      outcome: 'pass',
      artifact: { tree: git.run(['rev-parse', 'HEAD^{tree}']), commit: null },
    },
  ]);
  const commit = git.run(['rev-parse', 'HEAD']);
  const resumed = cli(root, 'resume');
  expect(resumed.status, resumed.stderr).toBe(0);
  expect(git.run(['rev-parse', 'HEAD'])).toBe(commit);
  const full = cli(root, 'receipts', 'T1', '--json');
  expect(full.status, full.stderr).toBe(0);
  expect(JSON.parse(full.stdout)).toMatchObject({
    schemaVersion: 1,
    taskId: 'T1',
    receipts: [
      {
        scope: 'attempt',
        outcome: 'pass',
        configurationHash: expect.stringMatching(/^[a-f0-9]{64}$/),
        artifact: { tree: git.run(['rev-parse', 'HEAD^{tree}']), commit },
        checks: [
          { id: 'acceptance:A1', status: 'pass' },
          { id: 'artifact', status: 'pass' },
          { id: 'model', status: 'pass' },
        ],
      },
    ],
  });
});

test('a worker success claim cannot turn a failed precheck or skipped work into a passing receipt', () => {
  const { root, memory, git } = project();
  writeFileSync(
    join(root, 'fail.test.mjs'),
    "import {test} from 'node:test';import assert from 'node:assert/strict';test('required',()=>assert.equal(1,2));",
  );
  git.run(['add', 'fail.test.mjs']);
  git.run(['commit', '-m', 'test: require failing control']);
  const base = git.run(['rev-parse', 'HEAD']);
  memory.write(
    'config.json',
    JSON.stringify({
      maxAttempts: 1,
      verificationCommands: [
        ['node', '--test', 'fail.test.mjs'],
        ['node', '--test', 'must-not-run.test.mjs'],
      ],
    }),
  );
  expect(cli(root, 'run').status).toBe(0);
  expect(cli(root, 'status', '--require-complete').status).toBe(2);
  expect(git.run(['rev-parse', 'HEAD'])).toBe(base);
  const result = cli(root, 'receipts', 'T1', '--json');
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout).receipts).toMatchObject([
    {
      outcome: 'fail',
      artifact: null,
      checks: [
        { id: 'required:1', status: 'fail', exitCode: 1 },
        { id: 'required:2', status: 'skipped' },
        { id: 'acceptance:A1', status: 'skipped' },
        { id: 'artifact', status: 'skipped' },
        { id: 'model', status: 'skipped' },
      ],
    },
  ]);
});

test('SIGKILL before a terminal verification receipt is unknown, not skipped or passed', () => {
  const { root } = project();
  const killed = spawnSync(
    process.execPath,
    [...loader, resolve('tests/crash-child.mjs'), root, 'verifier'],
    { encoding: 'utf8' },
  );
  expect(killed.signal, killed.stderr).toBe('SIGKILL');
  const partial = cli(root, 'receipts', 'T1', '--json');
  expect(partial.status, partial.stderr).toBe(0);
  expect(JSON.parse(partial.stdout).receipts).toMatchObject([
    {
      outcome: 'incomplete',
      checks: [
        { id: 'acceptance:A1', status: 'unknown' },
        { id: 'artifact', status: 'unknown' },
        { id: 'model', status: 'unknown' },
      ],
    },
  ]);
  expect(cli(root, 'resume').status).toBe(0);
  const finished = cli(root, 'receipts', 'T1', '--json');
  expect(
    JSON.parse(finished.stdout).receipts.map(
      (r: { outcome: string }) => r.outcome,
    ),
  ).toEqual(['incomplete', 'pass']);
});
