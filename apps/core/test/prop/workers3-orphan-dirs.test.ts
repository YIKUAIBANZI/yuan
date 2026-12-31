import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import { Ledger } from '../../src/ledger/db.ts';
import { cleanupOrphanTmp } from '../../src/workers/tmp-cleanup.ts';
import { validateRepo } from '../../src/workers/worktree.ts';
import { forAll } from './kit.ts';
import { scratch } from './workers3-shim-rig.ts';
import { platform } from '../../src/platform/index.ts';

it('清 /tmp 只删名字对得上、自己的真目录、且本账本里同后缀的票都结束了的', async () => {
  const d = scratch(); mkdirSync(join(d, 'data')); const ledger = new Ledger(join(d, 'data'));
  const root = join(d, 'tmp'); const outside = join(d, 'outside'); mkdirSync(outside); writeFileSync(join(outside, 'keep'), 'x');
  const uid = process.getuid?.() as number;
  // 文件归谁只有 Mac 认，Windows 上造不出「别人的」。
  const owned = platform.info.os !== 'windows';
  const seen = { removed: 0, active: 0, unknown: 0, link: 0, foreign: 0, collide: 0 };
  const SUFFIX = ['0123abcd', 'zzzzzzzz', 'a1b2c3d4'];
  await forAll((g) => ({
    tickets: g.list(() => ({ suffix: g.pick(SUFFIX), status: g.pick(['ended', 'ended', 'running', 'waiting_user', 'open']), upper: g.bool() }), 0, 4),
    entries: g.list(() => ({ name: g.pick([...SUFFIX.map((s) => `yuan-${s}`), 'yuan-0123abcd9', 'yuan-0123ABCD', 'yuan-t-abc', 'yuan-', 'other-0123abcd', '0123abcd', 'yuan-iiiiiiii']), kind: g.pick(['dir', 'dir', 'dir', 'file', 'link']) }), 1, 5),
    foreign: g.int(0, 4) === 0 && owned,
  }), ({ tickets, entries, foreign }) => {
    rmSync(root, { recursive: true, force: true }); mkdirSync(root);
    ledger.db.prepare('DELETE FROM tickets').run();
    tickets.forEach((t, i) => ledger.db.prepare("INSERT INTO tickets(id,title,goal,status,mandate,created_at,updated_at) VALUES(?,'t','g',?,'{}','x','x')").run(`tkt-${i}${t.upper ? t.suffix.toUpperCase() : t.suffix}`, t.status));
    const made = new Map<string, string>();
    for (const e of entries) {
      const path = join(root, e.name); if (made.has(e.name.toLowerCase())) continue;
      made.set(e.name.toLowerCase(), e.name);
      if (e.kind === 'dir') mkdirSync(path); else if (e.kind === 'file') writeFileSync(path, ''); else symlinkSync(outside, path);
    }
    const want = new Set<string>();
    for (const name of made.values()) {
      const e = entries.find((x) => x.name === name) as (typeof entries)[number];
      const suffix = SUFFIX.find((s) => name === `yuan-${s}`);
      const same = tickets.filter((t) => t.suffix === suffix);
      if (e.kind === 'dir' && !foreign && same.length && same.every((t) => t.status === 'ended')) want.add(name);
      if (suffix && e.kind === 'link' && same.length) seen.link++;
      if (suffix && e.kind === 'dir') {
        if (!same.length) seen.unknown++; else if (!same.every((t) => t.status === 'ended')) { seen.active++; if (same.some((t) => t.status === 'ended')) seen.collide++; } else if (foreign) seen.foreign++;
      }
    }
    // 造不出别人的文件：改成让清理以为自己是另一个人。
    const spy = owned ? vi.spyOn(process, 'getuid').mockReturnValue(foreign ? uid + 1 : uid) : undefined;
    try {
      const result = cleanupOrphanTmp(ledger, root);
      for (const name of made.values()) expect(existsSync(join(root, name)), name).toBe(!want.has(name));
      expect(result.removed).toBe(want.size);
      seen.removed += want.size;
    } finally { spy?.mockRestore(); }
    expect(existsSync(join(outside, 'keep'))).toBe(true);
  }, { runs: 300, seed: 1 });
  ledger.close();
  for (const [name, count] of Object.entries(seen)) if (owned || name !== 'foreign') expect(count, name).toBeGreaterThan(5);
});

const git = (...args: string[]) => execFileSync('git', args, { env: { PATH: process.env.PATH, HOME: homedir(), GIT_CONFIG_NOSYSTEM: '1' }, stdio: 'pipe' });
const { HOME, USERPROFILE } = process.env;
afterAll(() => { Object.assign(process.env, { HOME, ...(USERPROFILE && { USERPROFILE }) }); });
function tree() {
  const home = realpathSync(scratch()); process.env.HOME = home; process.env.USERPROFILE = home; // Windows 上 os.homedir() 认后一个。
  const repos = ['code/a', 'code/b', 'code/c', 'code/d', 'code/中 文', 'solo'];
  for (const r of repos) git('init', '-q', join(home, r));
  for (const dir of ['code/plain', 'code/a/sub/deep', 'empty', 'one/inner']) mkdirSync(join(home, dir), { recursive: true });
  git('init', '-q', join(home, 'one/r')); git('init', '-q', '--bare', join(home, 'bare.git'));
  writeFileSync(join(home, 'file.txt'), 'x'); symlinkSync(join(home, 'solo'), join(home, 'to-solo')); symlinkSync(join(home, 'code'), join(home, 'to-code'));
  // 目录 → 是仓库根（给出真路径）还是该列出的下属仓库。
  const roots = new Map<string, string>([...repos, 'one/r'].map((r): [string, string] => [r, r]).concat([['to-solo', 'solo'], ['to-code/a', 'code/a']]));
  const under = (names: string[]) => [...names].sort().slice(0, 3).map((n) => join(home, n));
  const CODE = ['code/a', 'code/b', 'code/c', 'code/d', 'code/中 文'];
  const plain = new Map<string, string[]>([['code', under(CODE)], ['to-code', under(CODE)], ['code/plain', []], ['code/a/sub', []], ['code/a/sub/deep', []], ['empty', []], ['one', under(['one/r'])], ['one/inner', []], ['bare.git', []], ['', under(['solo'])]]);
  return { home, roots, plain };
}

it('仓库路径的各种写法：~ 当主人目录展开，~user 拒，不存在的报原样，不是根的用中文指出下面的仓库', async () => {
  const { home, roots, plain } = tree();
  const seen = { root: 0, notRoot: 0, missing: 0, user: 0, listed: 0 };
  await forAll((g) => ({
    at: g.pick([...roots.keys(), ...plain.keys(), 'nope', 'code/nope', 'file.txt/x', '~code', '~banz/x']),
    form: g.pick(['abs', 'tilde', 'slash', 'dot'] as const),
  }), ({ at, form }) => {
    const base = form === 'tilde' ? (at ? `~/${at}` : '~') : join(home, at);
    const input = at.startsWith('~') ? at : form === 'slash' ? `${base}/` : form === 'dot' ? `${base}/.` : base;
    const call = () => validateRepo(input);
    if (at.startsWith('~')) { expect(call).toThrow(/^不支持 ~user 仓库路径$/u); seen.user++; return; }
    const root = roots.get(at);
    if (root !== undefined) { expect(call()).toBe(join(home, root)); seen.root++; return; }
    const repos = plain.get(at);
    if (repos === undefined) { expect(call).toThrow(`路径不存在：${input}`); seen.missing++; return; }
    let message = ''; try { call(); } catch (error) { message = (error as Error).message; }
    expect(message.startsWith('这个路径不是 git 仓库的根目录：')).toBe(true);
    expect(message.split('下面的 git 仓库：')[1]?.split('、') ?? []).toEqual(repos);
    seen.notRoot++; if (repos.length) seen.listed++;
  }, { runs: 150, seed: 2 });
  for (const [name, count] of Object.entries(seen)) expect(count, name).toBeGreaterThan(3);
});

it('派出去的是一个文件（~/file.txt）时，拒绝的话也是中文', () => {
  const { home } = tree();
  expect(() => validateRepo(join(home, basename('file.txt')))).toThrow(/^这个路径不是 git 仓库的根目录/u);
});
