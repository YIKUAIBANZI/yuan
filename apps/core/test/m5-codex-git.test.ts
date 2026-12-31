// 第 354 条：Codex 整个进程在 srt 里。真 srt 跑 git add/commit：放行本票几处后能提交；别的分支、tags、主仓库 config 仍写不了；不放行就提交不了（复现 11-10 真跑的失败）。
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { codexGitWritePaths, codexInstall, codexSrtSettings, srtCli } from '../src/workers/codex.ts';
import { resolveSandbox } from '../src/workers/sandbox.ts';
import { ensureWorktree, git } from '../src/workers/worktree.ts';
import { shortTmp } from './helpers.ts';
import { platform } from '../src/platform/index.ts';

const cleanups: (() => void)[] = [];
afterEach(() => { for (const c of cleanups.splice(0)) c(); });
function setup(withGit: boolean) {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-codex-git-'))); cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  const repo = join(d, 'repo'); mkdirSync(repo); git(repo, ['init']); git(repo, ['-c', 'user.name=Fake', '-c', 'user.email=fake@localhost', 'commit', '--allow-empty', '-m', 'base']);
  git(repo, ['branch', 'other']);
  const w = ensureWorktree(d, 'tkt-codexgit', 'codex git', repo);
  const tmp = shortTmp(); cleanups.push(() => rmSync(tmp, { recursive: true, force: true }));
  const config = resolveSandbox({ repo, home: homedir(), dataDir: join(d, 'data'), worktree: w.cwd, tmp, branch: w.branch });
  const settings = codexSrtSettings(config, w.cwd, join(d, 'codex-home'), codexInstall(), withGit ? codexGitWritePaths(w.cwd) : []);
  const file = join(d, 'srt.json'); writeFileSync(file, JSON.stringify(settings));
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: tmp, TMPDIR: tmp, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'W', GIT_AUTHOR_EMAIL: 'w@localhost', GIT_COMMITTER_NAME: 'W', GIT_COMMITTER_EMAIL: 'w@localhost' };
  const run = (script: string) => spawnSync(process.execPath, [srtCli(), '--settings', file, '-c', script], { cwd: w.cwd, env, encoding: 'utf8', timeout: 30000 });
  const rev = (ref: string) => execFileSync('git', ['rev-parse', ref], { cwd: repo, encoding: 'utf8' }).trim();
  return { repo, w, run, rev };
}

it.skipIf(platform.info.os === 'windows')('放行本票 git 几处：srt 里 git add/commit 成功，恰好 1 个新提交', () => {
  const { w, run, rev } = setup(true);
  writeFileSync(join(w.cwd, 'cx.txt'), '你好\n');
  const add = run('git add cx.txt'); expect(add.status, add.stderr).toBe(0);
  const commit = run("git commit -m 'add cx.txt'"); expect(commit.status, commit.stderr).toBe(0);
  expect(execFileSync('git', ['rev-list', '--count', `${rev('other')}..${w.branch}`], { cwd: w.cwd, encoding: 'utf8' }).trim()).toBe('1');
  expect(execFileSync('git', ['status', '--porcelain'], { cwd: w.cwd, encoding: 'utf8' })).toBe('');
}, 60000);

it.skipIf(platform.info.os === 'windows')('放行后仍写不了：别的分支、tags、主仓库 config', () => {
  const { repo, run, rev } = setup(true);
  const before = rev('other');
  expect(run('git update-ref refs/heads/other HEAD~0^{tree}').status).not.toBe(0);
  expect(run('git branch -f other HEAD').status).not.toBe(0);
  expect(rev('other')).toBe(before);
  expect(run('git tag t1').status).not.toBe(0);
  expect(spawnSync('git', ['tag', '-l'], { cwd: repo, encoding: 'utf8' }).stdout.trim()).toBe('');
  expect(run('git config core.hooksPath /tmp/x').status).not.toBe(0);
  expect(spawnSync('git', ['config', '--get', 'core.hooksPath'], { cwd: repo, encoding: 'utf8' }).stdout.trim()).toBe('');
}, 60000);

it.skipIf(platform.info.os === 'windows')('不放行（修复前）：git add 拿不到 index.lock', () => {
  const { w, run } = setup(false);
  writeFileSync(join(w.cwd, 'cx.txt'), '你好\n');
  const add = run('git add cx.txt');
  expect(add.status).not.toBe(0);
  expect(add.stderr).toContain('index.lock');
}, 60000);
