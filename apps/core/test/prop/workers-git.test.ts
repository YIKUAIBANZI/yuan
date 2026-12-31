// 真 srt 里跑 git：本单分支提交得了，仓库别处一个字节都改不动。
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { codexGitWritePaths, codexInstall, codexSrtSettings, srtCli } from '../../src/workers/codex.ts';
import { resolveSandbox } from '../../src/workers/sandbox.ts';
import { git } from '../../src/workers/worktree.ts';
import { verifyCompletion } from '../../src/workers/completion.ts';
import { fixture } from '../m3-fixture.ts';
import { baseWorkerEnv } from '../../src/workers/env.ts';
import { shortTmp, waitFor } from '../helpers.ts';
import { everyOne, forAll, type Draw } from './kit.ts';
import { platform } from '../../src/platform/index.ts';

const cleanups: string[] = [];
afterAll(() => { for (const d of cleanups) rmSync(d, { recursive: true, force: true }); });
const who = ['-c', 'user.name=F', '-c', 'user.email=f@localhost'];

function setup(branch: string) {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-prop-git-'))); const tmp = shortTmp(); cleanups.push(d, tmp);
  const repo = join(d, 'repo'); mkdirSync(repo); git(repo, ['init', '-q', '-b', 'main']); git(repo, [...who, 'commit', '-q', '--allow-empty', '-m', 'base']);
  // 前缀相近的邻居分支：放行本单的 ref 文件不能顺带放开它。
  git(repo, ['branch', `${branch}2`]); git(repo, ['branch', 'other']); git(repo, ['tag', 'v1']); git(repo, ['pack-refs', '--all']);
  git(repo, ['worktree', 'add', '-q', join(d, 'peer'), '-b', 'peer']);
  const cwd = join(d, 'work'); git(repo, ['worktree', 'add', '-q', cwd, '-b', branch]);
  const config = resolveSandbox({ repo, home: homedir(), dataDir: join(d, 'data'), worktree: cwd, tmp, branch });
  const settings = codexSrtSettings(config, cwd, join(d, 'codex-home'), codexInstall(), codexGitWritePaths(cwd));
  const file = join(d, 'srt.json'); writeFileSync(file, JSON.stringify(settings));
  // 和工人进程一样的 PATH：走 /usr/bin/git 垫片的话每条命令在沙盒里要多等一两秒。
  const env = { PATH: baseWorkerEnv(process.env).PATH ?? '/usr/bin:/bin', HOME: tmp, TMPDIR: tmp, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'W', GIT_AUTHOR_EMAIL: 'w@localhost', GIT_COMMITTER_NAME: 'W', GIT_COMMITTER_EMAIL: 'w@localhost' };
  const run = (script: string) => spawnSync(process.execPath, [srtCli(), '--settings', file, '-c', script], { cwd, env, encoding: 'utf8', timeout: 30000 });
  const common = join(repo, '.git');
  // 本单以外的一切：别的引用、主仓库 HEAD 和配置、别的 worktree。
  const outside = () => [
    git(repo, ['for-each-ref', '--format=%(refname) %(objectname)']).split('\n').filter((l) => !l.startsWith(`refs/heads/${branch} `)).join('\n'),
    ...['HEAD', 'config', 'packed-refs', 'worktrees/peer/HEAD', 'worktrees/work/gitdir', 'worktrees/work/commondir'].map((f) => readFileSync(join(common, f), 'utf8')),
    readdirSync(join(common, 'worktrees')).sort().join(), existsSync(join(common, 'refs/tags/t2')),
  ];
  return { repo, cwd, common, run, outside };
}

const forbidden = (branch: string, common: string) => [
  'git update-ref refs/heads/other HEAD', `git update-ref 'refs/heads/${branch}2' HEAD`, 'git update-ref refs/heads/main HEAD', 'git branch brand-new', 'git branch -f other HEAD', 'git branch -D other',
  'git tag t2', 'git tag -d v1', 'git config core.hooksPath /tmp/x', 'git pack-refs --all --prune', `git --git-dir='${common}' symbolic-ref HEAD refs/heads/other`,
  'git worktree prune --expire=now && git worktree remove --force ../peer', `echo x > '${common}/worktrees/peer/HEAD'`, `echo x >> '${common}/config'`, `echo x > '${common}/worktrees/work/gitdir'`,
];

it.skipIf(platform.info.os === 'windows')('任意分支名和任意顺序的写操作里：本单的提交都成，仓库别处纹丝不动', async () => {
  const cases: { branch: string; ops: number[]; commits: number }[] = [];
  await forAll((d: Draw) => ({ branch: `${d.pick(['yuan/', 'a/b/', '', '任务/'])}${d.pick(['t1', 'x-y', '改.1'])}`, ops: d.list(() => d.int(0, 14), 8, 10), commits: d.int(1, 3) }), (c) => { cases.push(c); }, { runs: 3, seed: 9 });
  let tried = 0;
  const results = cases.map(({ branch, ops, commits }, k) => {
    const s = setup(branch);
    // 三轮合起来把每种越界写都试到。
    const chosen = [...new Set([...ops, ...Array.from({ length: 5 }, (_, i) => k * 5 + i)])];
    const commit = Array.from({ length: commits }, (_, i) => `echo ${i} > f${i}.txt && git add f${i}.txt && git commit -q -m c${i}; echo "rc=$?"`);
    const before = s.outside();
    const bad = chosen.map((i) => `(${forbidden(branch, s.common)[i] as string}) >/dev/null 2>&1; true`);
    const r = s.run([...bad, ...commit].join('\n'));
    tried += chosen.length;
    return { branch, commits, chosen, stdout: r.stdout, before, after: s.outside(), count: git(s.repo, ['rev-list', '--count', `main..refs/heads/${branch}`]), dirty: git(s.cwd, ['status', '--porcelain']) };
  });
  const n = everyOne(results, ({ commits, stdout, before, after, count, dirty }) => {
    expect(stdout.match(/rc=\d+/g)).toEqual(Array(commits).fill('rc=0'));
    expect(count).toBe(String(commits)); expect(dirty).toBe('');
    expect(after).toEqual(before);
  });
  expect(n).toBe(3);
  expect(new Set(results.flatMap((r) => r.chosen)).size).toBe(15);
  expect(tried).toBeGreaterThan(20);
}, 30_000);

it.skipIf(platform.info.os === 'windows')('打包过引用的仓库里沙盒提交都算数，git 报的那句 packed-refs.lock 工人事先被告知不用管', async () => {
  const s = setup('yuan/t'); const baseline = git(s.cwd, ['rev-parse', 'HEAD']);
  const steps = ['echo a > a && git add a && git commit -q -m a', 'echo b >> a && git commit -q -am b', 'git commit -q --amend -m c', 'echo d > d && git add d && git commit -q -m d'];
  const r = s.run(steps.map((c) => `${c}; echo "rc=$?"`).join('\n'));
  expect(r.stdout.match(/rc=\d+/g)).toEqual(Array(steps.length).fill('rc=0'));
  const evidence = await verifyCompletion({ criteria: ['new_commit', 'clean_tree'], cwd: s.cwd, baseline, branch: 'yuan/t', ignore: [], testCommand: undefined, signal: new AbortController().signal, run: async () => ({ result: 'pass', exitCode: 0, outputTail: '' }) });
  expect(evidence.verification.map((v) => v.status)).toEqual(['pass', 'pass']);
  // 噪声是真的出现了，才轮得到说明。
  const noise = /[\w-]+-refs\.lock/.exec(r.stderr)?.[0];
  expect(noise).toBe('packed-refs.lock');
  let prompt = '';
  const f = fixture('normal', (input, adapter) => { prompt = input.prompt; return adapter.start(input); });
  await f.execute('start_assignment'); await waitFor(() => prompt !== '');
  expect(prompt).toContain(noise);
}, 30_000);
