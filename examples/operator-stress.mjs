import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';

// Only run against a disposable fixture created by this recipe. The crash hook
// terminates precisely its one local Relay process, not an existing agent run.
const cwd = resolve('dist/src');
const cli = join(cwd, 'cli.js');
assert(existsSync(cli), 'Build Relay first (pnpm build).');
const destination = process.argv[2]
  ? resolve(process.argv[2])
  : mkdtempSync(join(tmpdir(), 'relay-operator-stress-'));
if (process.argv[2]) {
  assert(
    !existsSync(destination),
    'Choose a new destination; existing files are not touched.',
  );
  mkdirSync(destination, { recursive: true });
}
const root = realpathSync(destination);
const dir = join(root, '.relay');
const git = (...args) =>
  execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const run = (...args) =>
  execFileSync(process.execPath, [cli, ...args], {
    cwd: root,
    encoding: 'utf8',
  });
const state = () => JSON.parse(run('status', '--json'));
const preflight = () => JSON.parse(run('preflight', '--json'));
const count = 12;
const width = 4;
const ids = Array.from({ length: count }, (_, index) => 'T' + (index + 1));
git('init', '-b', 'main');
git('config', 'user.name', 'Relay Offline Fixture');
git('config', 'user.email', 'relay-fixture@example.test');
writeFileSync(join(root, '.gitignore'), '.relay/\n');
writeFileSync(
  join(root, 'GOAL.md'),
  'Create and independently verify twelve named fixture files.\n',
);
writeFileSync(
  join(root, 'reference.txt'),
  'Trusted offline reference text.\n'.repeat(80),
);
writeFileSync(
  join(root, 'fixture.test.mjs'),
  `
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,readFileSync} from 'node:fs';
test('every existing fixture contains its exact greeting', () => {
  for (let i=1; i<=12; i++) {
    const path='T'+i+'.txt';
    if(existsSync(path)) assert.equal(readFileSync(path,'utf8'),'Hello T'+i+'\\n');
  }
});
`,
);
git('add', '.');
git('commit', '-m', 'test: seed offline operator stress fixture');
mkdirSync(dir);
const tasks = ids.map((id, i) => ({
  id,
  title: id,
  description: 'Write exact greeting for ' + id,
  acceptance: [
    {
      id: 'A1',
      description: 'Exact greeting file',
      kind: 'fileContains',
      path: id + '.txt',
      text: 'Hello ' + id,
    },
  ],
  size: 'S',
  status: 'todo',
  attempts: 0,
  priority: count - i,
  dependencies: i < width ? [] : [ids[i - width]],
}));
writeFileSync(
  join(dir, 'plan.json'),
  JSON.stringify({
    objective: 'Independent verification under interrupted parallel execution',
    milestones: [{ id: 'M1', title: 'Trusted synthetic fixture', tasks }],
  }),
);
writeFileSync(
  join(dir, 'config.json'),
  JSON.stringify({
    provider: 'mock',
    parallel: width,
    maxTasks: count,
    maxSteps: 60,
    verificationCommands: [['node', '--test', 'fixture.test.mjs']],
  }),
);
for (const id of ids) {
  const responses = [
    ...Array.from({ length: 16 }, () => ({
      content: '',
      toolCalls: [{ name: 'read', args: { path: 'reference.txt' } }],
    })),
    {
      content: '',
      toolCalls: [
        {
          name: 'write',
          args: { path: id + '.txt', content: 'Hello ' + id + '\n' },
        },
      ],
    },
    { content: 'Fixture ready for independent verification.' },
    {
      content: JSON.stringify({
        criteria: [{ id: 'A1', passed: true, evidence: 'Greeting matches' }],
        summary: 'Verified fixture',
      }),
    },
  ];
  writeFileSync(join(dir, 'mock-' + id + '.json'), JSON.stringify(responses));
}
const start = performance.now();
assert.equal(preflight().result, 'ready_to_run');
const hook = join(dir, 'crash-fixture.mjs');
writeFileSync(
  hook,
  `
import {Git} from ${JSON.stringify(pathToFileURL(join(cwd, 'git.js')).href)};
const run = Git.prototype.run;
Git.prototype.run = function (args) {
  const result = run.call(this,args);
  if (this.root === ${JSON.stringify(root)} && args[0] === 'merge')
    process.kill(process.pid,'SIGKILL');
  return result;
};
`,
);
const interrupted = spawnSync(
  process.execPath,
  [
    '--import',
    hook,
    cli,
    'run',
    '--parallel',
    String(width),
    '--max-tasks',
    String(count),
  ],
  { cwd: root, encoding: 'utf8', timeout: 120_000 },
);
assert.equal(
  interrupted.signal,
  'SIGKILL',
  interrupted.stderr + interrupted.stdout,
);
const cut = git('rev-parse', 'HEAD');
const checks = Array.from({ length: 3 }, () => preflight());
assert(
  checks.every(
    (check) => check.result === 'ready_to_resume' && check.width === width,
  ),
);
assert.equal(git('rev-parse', 'HEAD'), cut);
const during = state();
assert.equal(during.counts.done, 0);
assert.equal(during.state, 'active_checkpoint');
run('report');
assert(readFileSync(join(dir, 'report.html'), 'utf8').includes('0/12 tasks'));
run('resume', '--max-tasks', '6');
const partial = state();
assert(partial.counts.done > 0 && partial.counts.done < count);
run('auto', '--max-tasks', String(count));
const done = state();
assert.equal(done.state, 'complete', JSON.stringify(done));
assert.equal(done.counts.done, count);
assert.equal(preflight().result, 'complete');
run('report');
assert(readFileSync(join(dir, 'report.html'), 'utf8').includes('12/12 tasks'));
for (const id of ids) {
  const { receipts } = JSON.parse(run('receipts', id, '--json'));
  const passing = receipts.filter(
    (r) => r.scope === 'integration' && r.outcome === 'pass',
  );
  assert.equal(passing.length, 1, id);
  const { tree, commit } = passing[0].artifact;
  assert.equal(git('rev-parse', commit + '^{tree}'), tree);
  git('merge-base', '--is-ancestor', commit, 'HEAD');
  assert.equal(
    readFileSync(join(root, id + '.txt'), 'utf8'),
    'Hello ' + id + '\n',
  );
}
assert.equal(
  git('log', '--first-parent', '--format=%s')
    .split('\n')
    .filter((line) => /^merge\(T\d+\):/.test(line)).length,
  count,
);
assert.equal(JSON.parse(run('resume')).completed, 0);
console.log(
  JSON.stringify(
    {
      provider: 'mock',
      fixture: root,
      parallelWidth: width,
      tasks: count,
      interruptedAt: 'after merge, before integration checks',
      preflightReads: checks.length + 2,
      doneAtInterruption: during.counts.done,
      doneAfterBoundedResume: partial.counts.done,
      finalDone: done.counts.done,
      exactIntegrationReceipts: count,
      extraTasksOnFinalResume: 0,
      elapsedMs: Math.round(performance.now() - start),
    },
    null,
    2,
  ),
);
