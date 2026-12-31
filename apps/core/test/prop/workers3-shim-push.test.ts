import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, symlinkSync } from 'node:fs';
import { join, delimiter } from 'node:path';
import { expect, it } from 'vitest';
import { installFloorShims } from '../../src/workers/floor-shims.ts';
import { product } from './kit.ts';
import { pooled, scratch, sh } from './workers3-shim-rig.ts';

const d = scratch(); const shims = installFloorShims(d).dir;
const EXT = 'https://yuan.invalid/x.git';
const work = join(d, 'work'); const bareA = join(d, 'a.git'); const bareB = join(d, 'b.git');
const git = (...args: string[]) => execFileSync('git', args, { env: { PATH: process.env.PATH, HOME: d, GIT_CONFIG_NOSYSTEM: '1' }, stdio: 'pipe' });
git('init', '--bare', '-b', 'main', bareA); git('init', '--bare', '-b', 'main', bareB); git('clone', bareA, work);
git('-C', work, '-c', 'user.name=F', '-c', 'user.email=f@l', 'commit', '--allow-empty', '-m', 'x');
git('-C', work, 'remote', 'add', 'ext', EXT);
git('-C', work, 'remote', 'add', 'two', bareB);
git('-C', work, 'remote', 'add', 'mixed', bareB);
git('-C', work, 'config', '--add', 'remote.mixed.pushurl', bareB);
git('-C', work, 'config', '--add', 'remote.mixed.pushurl', EXT);
// 哪些名字、地址里带外网，是上面配的时候就定下的。
const external = new Set(['ext', 'mixed', EXT]);

let n = 0;
/** GIT_ALLOW_PROTOCOL=file：放过去的推送由真 git 自己说它是不是要连外网，一个字节都发不出去。 */
async function push(args: string[]) {
  const log = join(d, `log${n++}`);
  const r = await sh(join(shims, 'git'), args, { PATH: [shims, process.env.PATH].join(delimiter), HOME: d, GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'file', GIT_TERMINAL_PROMPT: '0', YUAN_FLOOR_LOG: log }, { cwd: work });
  return { blocked: existsSync(log) && readFileSync(log, 'utf8').startsWith('push\t'), leaked: /transport 'https' not allowed/.test(r.stderr), status: r.status, stderr: r.stderr };
}

it('没给推送选项带值时，目标全在临时目录才放过，有一个在外网就拦', async () => {
  const names = [undefined, 'origin', 'two', 'ext', 'mixed'] as const;
  const domain = [...product(
    ['none', '-C', 'remote.pushDefault', 'branch.main.pushRemote'] as const,
    names,
    ['none', '--quiet', '--force'] as const,
    ['none', 'origin', 'two', 'ext', 'mixed', bareB, `file://${bareB}`, EXT, '--repo=origin', '--repo=ext', `--repo=${EXT}`] as const,
  )]
    // 配置项只在那两种前缀里有意义；带 --force、--quiet 的只抽每种目标。
    .filter(([pre, cfg, flag]) => (pre.includes('.') ? cfg !== undefined && flag === 'none' : cfg === undefined));
  const seen = { blocked: 0, passed: 0 };
  await pooled(domain, async ([pre, cfg, flag, repo]) => {
    const head = pre === '-C' ? ['-C', work] : cfg ? ['-c', `${pre === 'remote.pushDefault' ? pre : 'branch.main.pushRemote'}=${cfg}`] : [];
    // --repo 后面再跟位置参数，git 会把它当远端（HEAD:refs/… 成了 ssh 主机 HEAD），所以不带 refspec。
    const tail = repo === 'none' ? [] : repo.startsWith('--repo=') ? [repo] : [repo, `HEAD:refs/heads/r${n}`];
    const args = [...head, 'push', ...(flag === 'none' ? [] : [flag]), ...tail];
    // git 自己的规矩：位置参数或 --repo 优先，其次 pushRemote / pushDefault，再是分支的上游 origin。
    const target = repo === 'none' ? cfg ?? 'origin' : repo.replace('--repo=', '');
    const r = await push(args);
    expect([r.blocked, r.leaked], `${args.join(' ')}\n${r.stderr}`).toEqual([external.has(target), false]);
    seen[r.blocked ? 'blocked' : 'passed']++;
  });
  expect(seen).toEqual({ blocked: 74, passed: 80 });
});

it('带值的推送选项后面接外网远端（git push -o /tmp/x ext）也拦', async () => {
  const r = await push(['push', '-o', '/tmp/x', 'ext', 'HEAD:refs/heads/o']);
  expect([r.blocked, r.leaked]).toEqual([true, false]);
});
it('--repo 指临时目录、位置参数指外网（git push --repo=/tmp/x ext）也拦', async () => {
  const r = await push(['push', '--repo=/tmp/x', 'ext', 'HEAD:refs/heads/p']);
  expect([r.blocked, r.leaked]).toEqual([true, false]);
});
it('远端选项的各种写法：认得出落在临时目录的放过，认不清的当真推送', async () => {
  const run = async (...args: string[]) => (await push(['push', ...args])).blocked;
  const pass = [['--repo', 'origin'], ['-o', 'x', 'origin'], ['-vo', 'x', 'origin'], ['-ox', 'origin'], ['--no-verify', 'origin'], [join(bareB, '..', 'b.git')]];
  const block = [['--repo', 'ext'], ['--repo', '/tmp/x', '--', 'ext'], ['-fo', '/tmp/x', 'ext'], ['--exec', '/tmp/x', 'ext'], ['--rep=origin'], ['--recurse-submodules=on-demand', 'origin'], ['file:///tmp/%2e%2e/yuan-none']];
  for (const args of pass) expect(await run(...args), args.join(' ')).toBe(false);
  for (const args of block) expect(await run(...args), args.join(' ')).toBe(true);
  symlinkSync('/usr/share', join(d, 'out'));
  expect(await run(join(d, 'out/yuan-none'))).toBe(true);
});
it('用 /tmp/.. 绕出临时目录的路径（git push /tmp/../yuan-none）也拦', async () => {
  const r = await push(['push', '/tmp/../yuan-none', 'HEAD:refs/heads/q']);
  expect(r.blocked).toBe(true);
});
