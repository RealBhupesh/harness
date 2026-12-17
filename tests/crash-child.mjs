import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Memory } from '../src/memory.ts';
import { Git } from '../src/git.ts';
import { ToolRunner } from '../src/tools.ts';
import { TracedProvider } from '../src/trace.ts';
import { MockProvider } from '../src/provider.ts';
import { Orchestrator } from '../src/orchestrator.ts';
import { ConfigSchema, defaultConfig } from '../src/schema.ts';
const [root, mode] = process.argv.slice(2);
const marker = join(root, '.relay/killed');
const kill = () => {
  if (!existsSync(marker)) {
    writeFileSync(marker, 'once');
    process.kill(process.pid, 'SIGKILL');
  }
};
const original = Memory.prototype.saveCheckpoint;
Memory.prototype.saveCheckpoint = function (cp) {
  original.call(this, cp);
  if (cp.phase === mode) kill();
};
const gitRun = Git.prototype.run;
Git.prototype.run = function (args, options) {
  const result = gitRun.call(this, args, options);
  if (mode === 'worktree-added' && args[0] === 'worktree' && args[1] === 'add')
    kill();
  return result;
};
const integrate = Git.prototype.integrate;
Git.prototype.integrate = function (...args) {
  integrate.apply(this, args);
  if (mode === 'merged') kill();
};
const run = ToolRunner.prototype.run;
ToolRunner.prototype.run = async function (...args) {
  const result = await run.apply(this, args);
  if (
    (mode === 'tool' && args[0].name === 'write') ||
    (mode === 'patch' && args[0].name === 'patch')
  )
    kill();
  return result;
};
const complete = TracedProvider.prototype.complete;
TracedProvider.prototype.complete = async function (req) {
  const result = await complete.call(this, req);
  if (mode === 'verifier' && req.role === 'verifier') kill();
  if (
    mode === 'prompt' &&
    req.role === 'worker' &&
    req.callId.endsWith('/worker/2')
  )
    kill();
  return result;
};
const script = JSON.parse(readFileSync(join(root, '.relay/mock.json'), 'utf8'));
const result = await new Orchestrator(
  root,
  ConfigSchema.parse({
    ...defaultConfig(),
    ...JSON.parse(new Memory(root).read('config.json') || '{}'),
  }),
  new MockProvider(script),
).run();
console.log(JSON.stringify(result));
