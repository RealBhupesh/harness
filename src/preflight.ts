import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { Git } from './git.js';
import type { Memory } from './memory.js';
import { assertMetadata } from './metadata.js';
import { ParallelJournalSchema } from './parallel.js';
import { ResponseSchema } from './provider.js';
import { ConfigSchema, allTasks, type Config } from './schema.js';
import { ToolRunner } from './tools.js';

type Check = {
  id: string;
  severity: 'pass' | 'warning' | 'blocker';
  message: string;
};

function inspectGit(root: string) {
  const git = new Git(root);
  const read = (...args: string[]) =>
    git.run(
      [
        '--no-optional-locks',
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.untrackedCache=false',
        ...args,
      ],
      { offline: true },
    );
  if (realpathSync(read('rev-parse', '--show-toplevel')) !== root)
    throw new Error('Open the top level of the Git worktree.');
  const head = read('rev-parse', '--verify', 'HEAD');
  const branch = read('branch', '--show-current') || null;
  const state = [
    'MERGE_HEAD',
    'CHERRY_PICK_HEAD',
    'REVERT_HEAD',
    'rebase-merge',
    'rebase-apply',
    'sequencer',
    'BISECT_START',
  ];
  const operations = read(
    'rev-parse',
    '--path-format=absolute',
    ...state.flatMap((name) => ['--git-path', name]),
  )
    .split('\n')
    .flatMap((path, i) => (existsSync(path) ? [state[i]!] : []));
  // Do not invoke status when a configured filter might execute a helper.
  // Listing key names does not read or expose their credential values.
  const filters = read('config', '--list', '--name-only', '--null')
    .split('\0')
    .some((name) => name.startsWith('filter.'));
  const worktreeScan = filters ? 'index_and_untracked' : 'root';
  const notMetadata = (path: string) => path && !path.startsWith('.relay/');
  // Both fallback queries use only Git metadata, not tracked content.
  // A globally configured filter must not hide staged or untracked changes.
  const dirty = filters
    ? new Set(
        [
          ...read('ls-files', '--others', '--exclude-standard', '-z').split(
            '\0',
          ),
          ...read(
            'diff-index',
            '--cached',
            '--name-only',
            '--no-renames',
            '--no-ext-diff',
            '--no-textconv',
            '--ignore-submodules=dirty',
            '-z',
            'HEAD',
            '--',
          ).split('\0'),
        ].filter(notMetadata),
      ).size || null
    : read(
        'status',
        '--porcelain=v1',
        '-z',
        '--untracked-files=all',
        '--no-renames',
        '--ignore-submodules=dirty',
      )
        .split('\0')
        .filter((line) => notMetadata(line.slice(3))).length;
  return { branch, head, dirty, worktreeScan, operations };
}

function lockState(memory: Memory) {
  const path = join(memory.dir, 'run.lock');
  if (!existsSync(memory.dir)) return 'none';
  assertMetadata(path);
  const raw = memory.read('run.lock');
  if (!raw) return existsSync(path) ? 'stale' : 'none';
  const { pid } = z
    .object({ pid: z.number().int().positive() })
    .parse(JSON.parse(raw));
  try {
    process.kill(pid, 0);
    return 'present';
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH')
      return 'stale';
    return 'unknown';
  }
}

export function preflight(memory: Memory) {
  const checks: Check[] = [];
  const add = (id: string, severity: Check['severity'], message: string) =>
    checks.push({ id, severity, message });
  let checkout: ReturnType<typeof inspectGit> | null = null;
  try {
    checkout = inspectGit(memory.root);
    if (!checkout.branch)
      add('branch', 'blocker', 'Checkout must be on a named branch.');
    if (checkout.operations.length)
      add(
        'git_operation',
        'blocker',
        'Finish or inspect the in-progress Git operation before using Relay.',
      );
    if (checkout.worktreeScan === 'index_and_untracked')
      add(
        'tracked_worktree',
        'warning',
        'Checked staged and untracked files only. Git filters are configured, so inspect unstaged tracked changes separately in a trusted environment.',
      );
    if (checkout.dirty !== null && checkout.dirty > 0)
      add(
        'worktree',
        'blocker',
        'Uncommitted changes outside .relay/ are present. Preserve them before proceeding.',
      );
    else if (checkout.worktreeScan === 'root')
      add(
        'worktree',
        'pass',
        'No uncommitted root worktree changes found outside .relay/.',
      );
  } catch {
    add(
      'git',
      'blocker',
      'Open the top level of a Git worktree with at least one commit and an available Git executable.',
    );
  }

  let config: Config | null = null;
  try {
    const raw = memory.read('config.json');
    if (raw) config = ConfigSchema.parse(JSON.parse(raw));
    else
      add(
        'configuration',
        'blocker',
        'No Relay configuration. Run relay init first.',
      );
  } catch {
    add(
      'configuration',
      'blocker',
      'Relay configuration is not readable, valid JSON matching the schema.',
    );
  }

  let snapshot: ReturnType<Memory['snapshot']> | null = null;
  let journal: z.infer<typeof ParallelJournalSchema> | null = null;
  try {
    const raw = memory.read('parallel.json');
    if (raw) {
      journal = ParallelJournalSchema.parse(JSON.parse(raw));
      snapshot = {
        source: 'parallel',
        plan: journal.plan,
        checkpoint: journal.checkpoint,
      };
    } else snapshot = memory.snapshot();
  } catch {
    add(
      'state',
      'blocker',
      'Relay plan or recovery state could not be read or validated; preserve the files for inspection.',
    );
  }
  const expectedBranch =
    journal?.baseBranch ?? snapshot?.checkpoint?.baseBranch ?? null;
  if (checkout?.branch && expectedBranch && checkout.branch !== expectedBranch)
    add(
      'recovery_branch',
      'blocker',
      'Resume from the branch recorded in the Relay checkpoint.',
    );

  try {
    const lock = lockState(memory);
    if (lock === 'present' || lock === 'unknown')
      add(
        'run_lock',
        'blocker',
        'Run lock may belong to an active process. Inspect that run before proceeding.',
      );
    if (lock === 'stale')
      add(
        'run_lock',
        'warning',
        'A stale lock is present. Preflight left it unchanged.',
      );
  } catch {
    add(
      'run_lock',
      'blocker',
      'Run lock cannot be inspected reliably; preserve and check it before proceeding.',
    );
  }

  const tasks = snapshot?.plan ? allTasks(snapshot.plan) : [];
  const byId = new Map(tasks.map((task) => [task.id, task.status]));
  const readyTasks = tasks
    .filter(
      (task) =>
        task.status === 'todo' &&
        task.dependencies.every((id) => byId.get(id) === 'done'),
    )
    .sort((a, b) => b.priority - a.priority)
    .map((task) => task.id);
  const activeTasks = new Set(
    tasks
      .filter((task) => task.status === 'in_progress')
      .map((task) => task.id),
  );
  const cp = snapshot?.checkpoint;
  if (cp?.taskId) activeTasks.add(cp.taskId);
  for (const entry of journal?.entries ?? [])
    if (!['done', 'failed'].includes(entry.stage))
      activeTasks.add(entry.taskId);
  if (cp?.taskId && ['EXECUTE', 'VERIFY', 'COMMIT'].includes(cp.phase)) {
    let ready = false;
    const branch = cp.branch;
    if (
      branch &&
      /^relay\/[A-Za-z][A-Za-z0-9_-]{0,63}\/[0-9]+-[a-f0-9]+$/.test(branch)
    ) {
      try {
        const worktree = new Git(memory.root).worktree(branch);
        ready =
          lstatSync(worktree).isDirectory() &&
          realpathSync(worktree) === worktree;
      } catch {
        // No worktree at the recorded location (or it is not readable).
      }
    }
    if (!ready)
      add(
        'recovery_worktree',
        'blocker',
        'The active task worktree is missing or unreadable. Preserve the checkpoint and restore the worktree before resuming.',
      );
  }
  const localCleanup =
    journal?.entries.some((entry) =>
      ['merging', 'reverting'].includes(entry.stage),
    ) ?? false;
  const complete =
    tasks.length > 0 &&
    tasks.every((task) => task.status === 'done') &&
    !activeTasks.size &&
    !localCleanup;

  if (snapshot && !snapshot.plan) {
    try {
      const path = join(memory.root, 'GOAL.md');
      assertMetadata(path);
      const goal = readFileSync(path, 'utf8');
      if (!goal.trim() || goal.includes('<<YOUR GOAL HERE'))
        add(
          'goal',
          'blocker',
          'Replace the GOAL.md placeholder with a real objective before planning.',
        );
    } catch {
      add(
        'goal',
        'blocker',
        'Provide a readable, regular GOAL.md before planning.',
      );
    }
  } else if (
    snapshot?.plan &&
    !complete &&
    !activeTasks.size &&
    !readyTasks.length &&
    !localCleanup
  )
    add(
      'plan',
      'blocker',
      'No tasks are runnable; inspect blockers and dependencies.',
    );

  const width = journal?.width ?? config?.parallel ?? null;
  const providers = config
    ? {
        planner: config.roleProviders.planner ?? config.provider,
        worker: config.roleProviders.worker ?? config.provider,
        verifier: config.roleProviders.verifier ?? config.provider,
      }
    : null;
  const exhausted = !!(
    cp &&
    config &&
    (cp.usage.tokens >= config.maxTokens ||
      cp.usage.cost >= config.maxCost ||
      cp.activeWallMs >= config.maxWallTimeMs)
  );
  if (!complete && exhausted)
    add(
      'budget',
      localCleanup ? 'warning' : 'blocker',
      localCleanup
        ? 'A saved integration needs cleanup. Resume can do local cleanup, but no new model work should run with exhausted caps.'
        : 'A cumulative budget is exhausted. Review the configured cap and recorded usage before resuming.',
    );

  if (config && providers && !complete) {
    if (
      new Set(Object.values(providers)).size > 1 &&
      Object.values(providers).includes('mock')
    )
      add(
        'providers',
        'blocker',
        'Role routing cannot mix mock and real providers.',
      );
    for (const name of new Set(Object.values(providers))) {
      if (name === 'codex-cli' || name === 'claude-cli')
        add(
          'provider_auth',
          'warning',
          `${name} authentication was not probed. Run relay doctor separately if desired.`,
        );
      if (
        (name === 'openai' || name === 'anthropic') &&
        !process.env[name === 'openai' ? 'OPENAI_API_KEY' : 'ANTHROPIC_API_KEY']
      )
        add(
          'provider_auth',
          'warning',
          `No ${name} API credential is visible. Static preflight does not verify access.`,
        );
    }
    if (
      snapshot &&
      Object.values(providers).every((name) => name === 'mock') &&
      !activeTasks.size &&
      !localCleanup &&
      (!snapshot.plan || readyTasks.length)
    ) {
      try {
        const global = memory.read('mock.json');
        const schema = z.array(ResponseSchema);
        const defaults = global ? schema.parse(JSON.parse(global)) : [];
        const targets = snapshot.plan && width && width > 1 ? readyTasks : [];
        if (!targets.length && !defaults.length)
          add(
            'mock',
            'blocker',
            'Mock mode needs a nonempty .relay/mock.json script.',
          );
        for (const id of targets) {
          const script = memory.read(`mock-${id}.json`);
          if (!(script ? schema.parse(JSON.parse(script)) : defaults).length)
            add(
              'mock',
              'blocker',
              `No mock script configured for runnable task ${id}.`,
            );
        }
      } catch {
        add(
          'mock',
          'blocker',
          'A required mock response script is not readable or valid.',
        );
      }
    }
    const tools = new ToolRunner(memory.root, config);
    const validate = (id: string, fn: () => void) => {
      try {
        fn();
      } catch {
        add(
          'check_policy',
          'blocker',
          `Verification check ${id} is outside the current command/path policy.`,
        );
      }
    };
    config.verificationCommands.forEach((argv, index) =>
      validate(`required:${index + 1}`, () => tools.validateCommand(argv)),
    );
    for (const task of tasks.filter((item) => item.status !== 'done'))
      for (const criterion of task.acceptance)
        validate(`${task.id}/${criterion.id}`, () => {
          if (criterion.kind === 'command')
            tools.validateCommand(criterion.argv);
          else tools.path(criterion.path);
        });
    if (!config.verificationCommands.length)
      add(
        'required_checks',
        'warning',
        'No repository-wide verification commands are configured; task criteria still apply.',
      );
  }

  const result = checks.some((check) => check.severity === 'blocker')
    ? 'blocked'
    : complete
      ? 'complete'
      : exhausted && localCleanup
        ? 'cleanup_only'
        : activeTasks.size || localCleanup
          ? 'ready_to_resume'
          : snapshot?.plan
            ? 'ready_to_run'
            : 'ready_to_plan';
  return {
    schemaVersion: 1,
    scope: 'static_only',
    result,
    source: snapshot?.source ?? null,
    checkout,
    expectedBranch,
    width,
    providers,
    activeTasks: [...activeTasks],
    readyTasks,
    nextAction: {
      blocked: 'Resolve blockers and run relay preflight again.',
      complete: 'Review the recorded results.',
      cleanup_only:
        'Inspect the interrupted integration, then use relay resume for local cleanup.',
      ready_to_resume: 'Use relay resume to recover the checkpoint.',
      ready_to_run: 'Use relay run when ready to execute.',
      ready_to_plan: 'Use relay plan when ready to generate a plan.',
    }[result],
    checks,
  } as const;
}
