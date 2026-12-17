import {
  existsSync,
  lstatSync,
  mkdirSync,
  readlinkSync,
  realpathSync,
  symlinkSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
export class Git {
  constructor(readonly root: string) {}
  run(args: string[], options: { offline?: boolean } = {}): string {
    return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
      cwd: this.root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 60000,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        GIT_TERMINAL_PROMPT: '0',
        GIT_PAGER: 'cat',
        ...(options.offline
          ? { GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' }
          : {}),
      },
    }).trimEnd();
  }
  branch(): string {
    const name = this.run(['branch', '--show-current']);
    if (!name) throw new Error('Relay requires a named branch');
    return name;
  }
  private ownsAttempt(path: string, expectedBranch?: string): boolean {
    const read = (git: Git, ...argv: string[]) =>
      git.run(['--no-optional-locks', ...argv], { offline: true });
    const identify = (git: Git) => {
      const lines = read(
        git,
        'rev-parse',
        '--path-format=absolute',
        '--show-toplevel',
        '--absolute-git-dir',
        '--git-common-dir',
      ).split('\n');
      if (lines.length !== 3) throw new Error('Unexpected Git identity');
      const [root, gitDir, common] = lines.map((line) => realpathSync(line));
      return { root, gitDir, common };
    };
    try {
      const root = realpathSync(this.root);
      const candidate = realpathSync(path);
      if (candidate !== join(root, '.relay', 'worktrees', basename(path)))
        return false;
      const parent = identify(this);
      const child = identify(new Git(candidate));
      if (
        parent.root !== root ||
        child.root !== candidate ||
        child.common !== parent.common ||
        child.gitDir === child.common
      )
        return false;
      // Common Git metadata alone is insufficient: a moved checkout keeps
      // that pointer but is not registered at its current filesystem path.
      return read(this, 'worktree', 'list', '--porcelain', '-z')
        .split('\0\0')
        .some((record) => {
          const [location, ...fields] = record.split('\0');
          return (
            location === `worktree ${candidate}` &&
            !fields.some((field) => field.startsWith('prunable')) &&
            fields.some((field) =>
              expectedBranch === undefined
                ? field.startsWith('branch refs/heads/')
                : field === `branch refs/heads/${expectedBranch}`,
            )
          );
        });
    } catch {
      return false;
    }
  }
  private dependencyLink(): 'ordinary' | 'managed' | 'unknown' {
    const worktrees = dirname(this.root);
    const relay = dirname(worktrees);
    if (basename(worktrees) !== 'worktrees' || basename(relay) !== '.relay')
      return 'ordinary';
    const parent = dirname(relay);
    const modules = join(this.root, 'node_modules');
    try {
      if (
        !lstatSync(modules, { throwIfNoEntry: false })?.isSymbolicLink() ||
        readlinkSync(modules) !== join(parent, 'node_modules') ||
        this.run(['ls-files', '--cached', '--', 'node_modules'])
      )
        return 'ordinary';
      return new Git(parent).ownsAttempt(this.root) ? 'managed' : 'unknown';
    } catch {
      return 'unknown';
    }
  }
  changes(): string[] {
    const lines = this.run([
      '--no-optional-locks',
      'status',
      '--porcelain',
      '--untracked-files=all',
    ])
      .split('\n')
      .filter(Boolean)
      .filter((line) => !line.slice(3).startsWith('.relay/'));
    if (
      lines.includes('?? node_modules') &&
      this.dependencyLink() === 'managed'
    )
      return lines.filter((line) => line !== '?? node_modules');
    return lines;
  }
  worktree(branch: string): string {
    return join(this.root, '.relay', 'worktrees', branch.replaceAll('/', '-'));
  }
  prepare(branch: string, baseSha: string): string {
    const path = this.worktree(branch);
    const worktrees = dirname(path);
    for (const directory of [dirname(worktrees), worktrees]) {
      const entry = lstatSync(directory, { throwIfNoEntry: false });
      if (entry && !entry.isDirectory())
        throw new Error(
          'Attempt worktree location must not pass through a symlink or non-directory',
        );
    }
    const existing = lstatSync(path, { throwIfNoEntry: false });
    const assertOwned = () => {
      if (!this.ownsAttempt(path, branch))
        throw new Error(
          'Attempt path is not a registered linked worktree of this repository',
        );
    };
    if (existing) {
      if (!existing.isDirectory())
        throw new Error(
          'Attempt path is not a registered linked worktree of this repository',
        );
      assertOwned();
    } else {
      if (this.changes().length)
        throw new Error('Repository must be clean before a task');
      mkdirSync(worktrees, { recursive: true });
      this.run(['worktree', 'add', '-b', branch, path, baseSha]);
    }
    // The worktree can already exist after a crash between Git creation and
    // dependency setup. Finish setup without replacing any attempt-local entry.
    const modules = join(this.root, 'node_modules');
    const attemptModules = join(path, 'node_modules');
    if (
      existsSync(modules) &&
      !lstatSync(attemptModules, { throwIfNoEntry: false })
    ) {
      if (!existing) assertOwned();
      symlinkSync(modules, attemptModules, 'dir');
    }
    return path;
  }
  diff(): string {
    this.stage();
    return this.run(['diff', '--cached', '--no-ext-diff', '--no-textconv']);
  }
  private stage() {
    // Enumerate changes rather than naming an ignored metadata directory in an exclusion pathspec.
    const names = [
      ...new Set(
        this.run([
          'ls-files',
          '--modified',
          '--deleted',
          '--others',
          '--exclude-standard',
          '-z',
        ])
          .split('\0')
          .filter((name) => name && !name.startsWith('.relay/')),
      ),
    ];
    // A directory-only ignore pattern does not match the runtime symlink.
    // Never add Relay's own untracked dependency link to the verified tree.
    if (names.includes('node_modules')) {
      const link = this.dependencyLink();
      if (link === 'unknown')
        throw new Error(
          'Cannot verify Relay dependency link ownership; refusing to stage changes',
        );
      if (link === 'managed') names.splice(names.indexOf('node_modules'), 1);
    }
    for (let start = 0; start < names.length; start += 100)
      this.run([
        'add',
        '--all',
        '--',
        ...names.slice(start, start + 100).map((name) => `:(literal)${name}`),
      ]);
  }
  commit(taskId: string, title: string, expectedTree?: string) {
    this.stage();
    if (expectedTree && this.run(['write-tree']) !== expectedTree)
      throw new Error('Verification artifact changed before commit');
    const names = this.run(['diff', '--cached', '--name-only', '-z'])
      .split('\0')
      .filter(Boolean);
    if (names.some((name) => /(^|\/)(\.env[^/]*|.*\.(pem|key))$/.test(name)))
      throw new Error('Secret file detected');
    const diff = this.run([
      'diff',
      '--cached',
      '--no-ext-diff',
      '--no-textconv',
    ]);
    if (
      this.run(['diff', '--cached', '--diff-filter=D', '--name-only', '-z'])
        .split('\0')
        .filter(Boolean).length > 5
    )
      throw new Error(
        'Human approval required for deleting more than five files',
      );
    if (
      /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\b(?:sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[A-Z0-9]{16})\b/.test(
        diff,
      )
    )
      throw new Error('Potential secret detected in staged changes');
    if (!names.length) throw new Error('No task changes to commit');
    this.run([
      'commit',
      '-m',
      `feat(${taskId}): ${title.replace(/[\r\n]/g, ' ').slice(0, 120)}`,
    ]);
  }
  integrate(base: string, branch: string) {
    this.run(['checkout', base]);
    this.run(['merge', '--ff-only', branch]);
  }
}
