#!/usr/bin/env node
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { ConfigSchema } from './schema.js';
import { Memory } from './memory.js';
import { createProvider } from './provider-factory.js';
import { generatePlan } from './planning.js';
import { economyProfile, SelectionSchema } from './profiles.js';
import { runAutomatically } from './autonomy.js';
import { CLIProvider } from './cli-provider.js';
import { answer } from './questions.js';
import { ParallelCoordinator } from './parallel.js';
import { Orchestrator } from './orchestrator.js';
import { TracePageOptions, TraceStore, report } from './trace.js';
import { status, statusText } from './status.js';
import { readReceipts } from './receipts.js';
import { preflight } from './preflight.js';

function traceOptions(args: string[]) {
  const [taskId, ...flags] = args;
  if (!taskId || taskId.startsWith('-'))
    throw new Error(
      'Expected trace <taskId> [--json [--after ID] [--limit N]]',
    );
  if (!flags.length) return { taskId, page: null };
  if (flags.shift() !== '--json')
    throw new Error('Trace paging requires --json');
  const opts: Record<string, string> = {};
  for (let i = 0; i < flags.length; i += 2) {
    const flag = flags[i]!;
    const value = flags[i + 1];
    if ((flag !== '--after' && flag !== '--limit') || !value || flag in opts)
      throw new Error('Expected --after ID or --limit N (each at most once)');
    opts[flag] = value;
  }
  return {
    taskId,
    page: TracePageOptions.parse({
      after: opts['--after'],
      limit: opts['--limit'],
    }),
  };
}
export async function main(argv = process.argv.slice(2), root = process.cwd()) {
  const [command, ...args] = argv;
  if (!command || command === '--help') {
    console.log(
      'relay init [--profile economy --provider codex-cli|claude-cli|hybrid] | profile economy --provider NAME | doctor | preflight [--json] | plan | auto [--max-tasks N] [--parallel N] | run [--max-tasks N] [--parallel N] | resume [--max-tasks N] | status [--json] [--require-complete] | trace <taskId> [--json [--after ID] [--limit N]] | receipts <taskId> [--json] | report | answer <taskId> <text>',
    );
    return;
  }
  const memory = new Memory(root, !['status', 'preflight'].includes(command));
  if (command === 'preflight') {
    if (args.length > 1 || (args[0] !== undefined && args[0] !== '--json'))
      throw new Error('Expected preflight [--json]');
    const result = preflight(memory);
    console.log(
      args[0] === '--json'
        ? JSON.stringify(result)
        : [
            `Relay preflight: ${result.result} (static only)`,
            ...(result.checkout?.branch
              ? [`Branch: ${result.checkout.branch}`]
              : []),
            ...(result.activeTasks.length
              ? [`Active tasks: ${result.activeTasks.join(', ')}`]
              : []),
            ...(result.readyTasks.length
              ? [`Ready tasks: ${result.readyTasks.join(', ')}`]
              : []),
            ...result.checks.map(
              (check) => `${check.severity}: ${check.message}`,
            ),
            result.nextAction,
          ].join('\n'),
    );
    return result.result === 'blocked' ? 2 : 0;
  }
  if (command === 'init' || command === 'profile') {
    let selection: import('./profiles.js').Selection = 'codex-cli',
      economy = command === 'profile';
    const options = command === 'profile' ? args.slice(1) : args;
    if (command === 'profile' && args[0] !== 'economy')
      throw new Error('Expected profile economy --provider NAME');
    for (let i = 0; i < options.length; i += 2) {
      if (options[i] === '--profile' && options[i + 1] === 'economy')
        economy = true;
      else if (options[i] === '--provider')
        selection = SelectionSchema.parse(options[i + 1]);
      else
        throw new Error(
          'Expected --profile economy --provider codex-cli|claude-cli|hybrid',
        );
    }
    if (options.includes('--provider') && !economy)
      throw new Error('--provider requires --profile economy');
    if (command === 'profile') {
      const { RunLock } = await import('./lock.js');
      const release = new RunLock(memory.dir).acquire();
      try {
        if (memory.checkpoint()?.taskId || memory.read('parallel.json'))
          throw new Error('Stop active work before changing the profile.');
        memory.write(
          'config.json',
          JSON.stringify(
            economyProfile(
              selection,
              ConfigSchema.parse(
                JSON.parse(memory.read('config.json') || '{}'),
              ),
            ),
            null,
            2,
          ),
        );
        console.log('Economy profile saved; existing tighter caps preserved.');
        return;
      } finally {
        release();
      }
    }
    if (!memory.read('config.json'))
      memory.write(
        'config.json',
        JSON.stringify(
          economy ? economyProfile(selection) : ConfigSchema.parse({}),
          null,
          2,
        ),
      );
    for (const file of [
      'STATE.md',
      'PLAN.md',
      'LOG.md',
      'DECISIONS.md',
      'LEARNINGS.md',
      'QUESTIONS.md',
    ])
      if (!memory.read(file))
        memory.write(file, `# ${file.replace('.md', '')}\n`);
    console.log(
      'Initialized .relay/; configure provider, Git ignores and supply GOAL.md.',
    );
    return;
  }
  if (command === 'answer') {
    if (!args[0]) throw new Error('Expected task ID and answer');
    answer(memory, args[0], args.slice(1).join(' '));
    console.log('Answer saved; task is eligible for retry.');
    return;
  }
  if (command === 'trace' || command === 'report') {
    const trace = command === 'trace' ? traceOptions(args) : null;
    const store = new TraceStore(memory.dir);
    try {
      if (trace) {
        console.log(
          trace.page
            ? JSON.stringify(store.page(trace.taskId, trace.page))
            : store
                .events(trace.taskId)
                .map((e) => `${e.time} ${e.kind} ${e.payload}`)
                .join('\n'),
        );
      } else {
        report(memory, store);
        console.log('Saved .relay/report.html');
      }
    } finally {
      store.close();
    }
    return;
  }
  if (command === 'receipts') {
    const [taskId, flag, ...extra] = args;
    if (
      !taskId ||
      !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(taskId) ||
      (flag !== undefined && flag !== '--json') ||
      extra.length
    )
      throw new Error('Expected receipts <taskId> [--json]');
    const store = new TraceStore(memory.dir);
    try {
      const result = readReceipts(store, taskId);
      if (flag === '--json') console.log(JSON.stringify(result));
      else if (!result.receipts.length)
        console.log(`No verification receipts recorded for ${taskId}.`);
      else
        console.log(
          result.receipts
            .map((receipt) =>
              [
                `${receipt.scope} ${receipt.outcome} · ${receipt.attemptRef} · ${receipt.recordedAt}`,
                `  tree: ${receipt.artifact?.tree ?? 'not pinned'}`,
                `  commit: ${receipt.artifact?.commit ?? 'not recorded'}`,
                ...receipt.checks.map(
                  (step) =>
                    `  ${step.status.padEnd(11)} ${step.id} ${step.label}${step.exitCode === undefined ? '' : ` (exit ${step.exitCode})`}`,
                ),
                ...(receipt.reason ? [`  reason: ${receipt.reason}`] : []),
              ].join('\n'),
            )
            .join('\n'),
        );
    } finally {
      store.close();
    }
    return;
  }
  if (command === 'status') {
    if (args.some((flag) => flag !== '--json' && flag !== '--require-complete'))
      throw new Error('Expected status [--json] [--require-complete]');
    const result = status(memory);
    console.log(
      args.includes('--json') ? JSON.stringify(result) : statusText(result),
    );
    return args.includes('--require-complete') && result.state !== 'complete'
      ? 2
      : 0;
  }
  if (!['plan', 'run', 'resume', 'auto', 'doctor'].includes(command))
    throw new Error(`Unknown command: ${command}`);
  const config = ConfigSchema.parse(
    JSON.parse(memory.read('config.json') || '{}'),
  );
  if (command === 'doctor') {
    const names = new Set([
      config.roleProviders.planner ?? config.provider,
      config.roleProviders.worker ?? config.provider,
      config.roleProviders.verifier ?? config.provider,
    ]);
    for (const name of names) {
      if (name === 'codex-cli' || name === 'claude-cli') {
        const provider = new CLIProvider(
          name === 'codex-cli' ? 'codex' : 'claude',
          config,
        );
        try {
          await provider.probe();
          console.log(
            JSON.stringify({
              provider: name,
              ready: true,
              billing: 'subscription',
              scope: 'installation and authentication only',
            }),
          );
        } catch (error) {
          console.log(
            JSON.stringify({
              provider: name,
              ready: false,
              reason: error instanceof Error ? error.message : String(error),
            }),
          );
        }
      } else
        console.log(
          JSON.stringify({
            provider: name,
            ready:
              name === 'mock' ||
              !!process.env[
                name === 'openai' ? 'OPENAI_API_KEY' : 'ANTHROPIC_API_KEY'
              ],
            billing: name === 'mock' ? 'mock' : 'api',
          }),
        );
    }
    return;
  }
  const provider = createProvider(config, memory);
  if (command === 'plan') {
    await generatePlan(memory, config, provider);
    console.log('Plan saved.');
    return;
  }
  if (command === 'auto' && !memory.read('plan.json')) {
    const saved = memory.checkpoint()?.snapshotPlan;
    if (saved) memory.savePlan(saved);
    else await generatePlan(memory, config, provider);
  }
  let max = config.maxTasks,
    width = config.parallel;
  const existingParallel = memory.read('parallel.json');
  if (existingParallel)
    width = z
      .object({ width: z.number().int().positive() })
      .parse(JSON.parse(existingParallel)).width;
  for (let i = 0; i < args.length; i += 2) {
    const value = z.coerce
      .number()
      .int()
      .positive()
      .parse(args[i + 1]);
    if (args[i] === '--max-tasks') max = value;
    else if (args[i] === '--parallel') width = z.number().max(8).parse(value);
    else throw new Error('Expected --max-tasks N or --parallel N');
  }
  const batch = (limit: number) =>
    width > 1 || existingParallel
      ? new ParallelCoordinator(root, config, (task) =>
          createProvider(config, memory, task.id),
        ).run(width, limit)
      : new Orchestrator(root, config, provider).run(limit);
  console.log(
    JSON.stringify(
      command === 'auto'
        ? await runAutomatically(memory, config, batch, max)
        : await batch(max),
    ),
  );
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
)
  main()
    .then((code) => {
      if (code !== undefined) process.exitCode = code;
    })
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });
