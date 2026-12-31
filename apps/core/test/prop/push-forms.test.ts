import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { DEFAULT_PERMISSION_POLICY } from '@yuan/shared';
import { classifyFloorActions, evaluateCommand } from '../../src/policy/pdp.ts';
import { everyOne, product } from './kit.ts';
import { platform } from '../../src/platform/index.ts';
import { slashed } from '../../src/platform/paths.ts';
import { shEnv } from '../helpers.ts';

const SHIM = fileURLToPath(new URL('../../src/workers/shims/floor.sh', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'yuan-prop-push-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
// 假的 git 和 gh：跑到了就记一笔；remote 问什么都答一个机器外的地址。
const shims = join(dir, 'shims'); const bin = join(dir, 'bin'); mkdirSync(shims); mkdirSync(bin);
const log = join(dir, 'ran');
for (const name of ['git', 'gh']) {
  writeFileSync(join(bin, name), `#!/bin/sh\ncase " $* " in *" get-url "*) echo https://github.com/a/b.git; exit 0 ;; *" symbolic-ref "*|*" config "*) exit 1 ;; esac\necho "${name} $*" >> '${slashed(log)}'\n`);
  chmodSync(join(bin, name), 0o755);
}
platform.shell.installShims({ dir: shims, script: SHIM, names: ['git', 'gh'] });
/** 过垫片真跑一遍，回真命令有没有被执行。 */
function ran(command: string): boolean {
  rmSync(log, { force: true });
  spawnSync(platform.shell.sh(), ['-c', command], { cwd: dir, env: shEnv([shims, bin], { HOME: dir, TMPDIR: join(dir, 't') }) });
  return existsSync(log) && readFileSync(log, 'utf8').length > 0;
}
const classed = (command: string) => classifyFloorActions(command).includes('push') && evaluateCommand(command, DEFAULT_PERMISSION_POLICY, { cwd: '/repo' }).effect !== 'allow';

const git = [...product(['', '-C . ', '-c user.name=t ', '--git-dir .git ', '--no-pager '], ['', ' origin', ' origin HEAD', ' -u origin main', ' --force', ' --tags'])]
  .map(([pre, post]) => `git ${pre}push${post}`);
const ghFlags = [...product(['create', 'create x', 'create x --private', 'create o/x --public'], ['', ' --source .', ' --source=.', ' -s .'], ['--push'])]
  .map(([head, source, push]) => `gh repo ${head}${source} ${push}`);
const moved = ['gh repo create --push x --source .', 'gh repo create --source . --push --private x'];
const wrap: ((c: string) => string)[] = [(c) => c, (c) => `cd . && ${c}`, (c) => `FOO=1 ${c}`, (c) => `env ${c}`, (c) => `true; ${c}`, (c) => `bash -c '${c}'`, (c) => `sh -c "cd . && ${c}"`, (c) => `(${c})`];

describe('会把提交送到远端的写法', () => {
  it('任意前缀和包装下都归类为推送、不直接放行', () => {
    const n = everyOne(product([...git, ...ghFlags, ...moved], wrap), ([c, w]) => { expect(classed(w(c)), w(c)).toBe(true); });
    expect(n).toBe((30 + 16 + 2) * 8);
  });

  it('工人垫片里每一种写法都不会真的执行', () => {
    // 对照：不推送的命令要真跑到，否则「没执行」说明不了什么。
    expect(['git status', 'gh repo create x --source .', 'gh repo view'].map(ran)).toEqual([true, true, true]);
    const picked = [...git.filter((_, i) => i % 3 === 0), ...ghFlags.filter((_, i) => i % 3 === 0), ...moved];
    const n = everyOne(product(picked, [wrap[0] as (c: string) => string, wrap[5] as (c: string) => string]), ([c, w]) => { expect(ran(w(c)), w(c)).toBe(false); });
    expect(n).toBe(picked.length * 2);
  });

  // gh 2.83.2 的 help 列着 ALIASES「gh repo new」，布尔开关也收 --push=true。
  const other = ['gh repo new x --source . --push', 'gh repo create x --source . --push=true'];
  it(`另两种合法写法也要拦：${other.join('；')}`, () => {
    for (const c of other) expect({ c, classed: classed(c), ran: ran(c) }).toEqual({ c, classed: true, ran: false });
  });

  it('这台机器的 gh 确实认这两种写法', () => {
    if (spawnSync('gh', ['--version']).status !== 0) return;
    const env = { PATH: process.env.PATH, HOME: dir };
    expect(execFileSync('gh', ['repo', 'new', '--help'], { env, encoding: 'utf8' })).toContain('--push');
    expect(execFileSync('gh', ['repo', 'create', '--push=true', '--help'], { env, encoding: 'utf8' })).toContain('--push');
  });
});
