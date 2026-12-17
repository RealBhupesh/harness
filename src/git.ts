import {
  existsSync,
  lstatSync,
  mkdirSync,
  readlinkSync,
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
  private isUntrackedDependencyLink(): boolean {
    const worktrees = dirname(this.root);
    const relay = dirname(worktrees);
    if (basename(worktrees) !== 'worktrees' || basename(relay) !== '.relay')
      return false;
    const modules = join(this.root, 'node_modules');
    return (
      lstatSync(modules, { throwIfNoEntry: false })?.isSymbolicLink() ===
        true &&
      readlinkSync(modules) === join(dirname(relay), 'node_modules') &&
      !this.run(['ls-files', '--cached', '--', 'node_modules'])
    );
  }
  changes(): string[] {
    const lines = this.run(['status', '--porcelain', '--untracked-files=all'])
      .split('\n')
      .filter(Boolean)
      .filter((line) => !line.slice(3).startsWith('.relay/'));
    if (lines.includes('?? node_modules') && this.isUntrackedDependencyLink())
      return lines.filter((line) => line !== '?? node_modules');
    return lines;
  }
  worktree(branch: string): string {
    return join(this.root, '.relay', 'worktrees', branch.replaceAll('/', '-'));
  }
  prepare(branch: string, baseSha: string): string {
    const path = this.worktree(branch);
    if (existsSync(path)) {
      const existing = new Git(path);
      if (
        existing.run(['rev-parse', '--show-toplevel']) !== path ||
        existing.branch() !== branch
      )
        throw new Error(
          'Attempt worktree metadata is incomplete or unexpected',
        );
    } else {
      if (this.changes().length)
        throw new Error('Repository must be clean before a task');
      mkdirSync(join(this.root, '.relay', 'worktrees'), { recursive: true });
      this.run(['worktree', 'add', '-b', branch, path, baseSha]);
    }
    // The worktree can already exist after a crash between Git creation and
    // dependency setup. Finish setup without replacing any attempt-local entry.
    const modules = join(this.root, 'node_modules');
    const attemptModules = join(path, 'node_modules');
    if (
      existsSync(modules) &&
      !lstatSync(attemptModules, { throwIfNoEntry: false })
    )
      symlinkSync(modules, attemptModules, 'dir');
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
    if (names.includes('node_modules') && this.isUntrackedDependencyLink())
      names.splice(names.indexOf('node_modules'), 1);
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
