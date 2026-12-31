import { existsSync, readFileSync, symlinkSync } from 'node:fs';
import { join, delimiter } from 'node:path';
import { expect, it } from 'vitest';
import { installFloorShims } from '../../src/workers/floor-shims.ts';
import { forAll } from './kit.ts';
import { boxes, pooled, scratch, sh } from './workers3-shim-rig.ts';
import { platform } from '../../src/platform/index.ts';

const d = scratch(); const { bare, fake } = boxes(d);
const shims = installFloorShims(d).dir;
const read = (file: string) => existsSync(file) ? readFileSync(file, 'utf8') : '';
let n = 0;
const env = (path: string[], extra: Record<string, string> = {}) => {
  const id = n++; const files = { log: join(d, `log${id}`), ran: join(d, `ran${id}`), in: join(d, `in${id}`) };
  return { files, env: { PATH: path.join(delimiter), HOME: d, YUAN_FLOOR_LOG: files.log, RAN: files.ran, IN: files.in, ...extra } };
};

// 期望的类别照地板的定义手写；'' 是该放过的。
const COMMANDS: [string, string[], string][] = [
  ['git', ['push'], 'push'], ['git', ['-C', '.', 'merge', 'x'], 'merge'], ['git', ['status'], ''],
  ['gh', ['pr', 'create'], 'external_send'], ['gh', ['pr', 'merge', '1'], 'merge'], ['gh', ['release', 'create', 'v1'], 'publish'], ['gh', ['pr', 'view'], ''],
  ['npm', ['publish'], 'publish'], ['npm', ['run', 'deploy'], 'deploy'], ['npm', ['test'], ''],
  ['pnpm', ['publish'], 'publish'], ['pnpm', ['dlx', 'vercel', 'deploy'], 'deploy'], ['pnpm', ['i'], ''],
  ['yarn', ['publish'], 'publish'], ['yarn', ['dlx', 'wrangler', 'deploy'], 'deploy'], ['yarn', ['add', 'x'], ''],
  ['npx', ['vercel', 'deploy'], 'deploy'], ['npx', ['vitest'], ''],
  ['vercel', ['deploy'], 'deploy'], ['vercel', ['ls'], ''], ['wrangler', ['deploy'], 'deploy'], ['wrangler', ['dev'], ''],
  [platform.shell.vaultTools[0] as string, ['dump-keychain'], 'credentials'],
  ['ssh', ['h.invalid', 'git push'], 'push'], ['ssh', ['h.invalid', 'ls'], ''],
  ['scp', ['/x/.ssh/id_rsa', 'h.invalid:'], 'credentials'], ['scp', ['a.txt', 'h.invalid:'], ''],
  ['sftp', ['h.invalid'], ''], ['rsync', ['-a', 'a', 'b'], ''],
];

it('受管命令装没装，分类和记账都一样，拦的绝不回 command not found', async () => {
  let blocked = 0; let cannot = 0;
  const done = await pooled(COMMANDS, async ([name, args, category]) => {
    const where = `${name} ${args.join(' ')}`;
    for (const installed of [true, false]) {
      // Windows 上 Git 自带这几个，做不出「没装」。
      if (!installed && process.platform === 'win32' && ['git', 'ssh', 'scp', 'sftp'].includes(name)) { if (category) cannot++; continue; }
      const e = env(installed ? [shims, fake, bare] : [shims, bare]);
      const r = await sh(join(shims, name), args, e.env, { cwd: d });
      expect(read(e.files.log), where).toBe(category && `${category}\t${where}\n`);
      expect(read(e.files.ran), where).toBe(!category && installed ? `${where}\n` : '');
      expect(r.status, `${where} ${r.stderr}`).toBe(category ? 1 : installed ? 0 : 127);
      if (category) blocked++;
    }
  });
  expect([done, blocked + cannot]).toEqual([COMMANDS.length, 2 * COMMANDS.filter((c) => c[2]).length]);
});

it.skipIf(platform.info.os === 'windows')('放开登录后，只写 Claude Code 条目的输入原样到真命令，夹着别的条目就整份拦下', async () => {
  const seen = { passed: 0, blocked: 0 };
  await forAll((g) => {
    const value = () => g.text(['00', 'ab', ' ', "'", '\\n', '\\', '%s', '$HOME', '`id`', '"'], 6);
    const own = () => `add-generic-password -U -a "${g.pick(['me', 'a b'])}" -s "${g.pick(['Claude Code', 'Claude Code-credentials', 'Claude Code-x y'])}" -X "${value()}"`;
    const other = () => g.pick([`add-generic-password -U -a "me" -s "yuan" -X "${value()}"`, 'delete-generic-password -s yuan', 'find-generic-password -w -s "GitHub"', 'dump-keychain -d',
      'find-generic-password -w -s "claude code"', 'export -o /tmp/k', "find-generic-password -w -s 'gh:github.com'"]);
    const lines = g.list(() => g.int(0, 3) ? { text: own(), foreign: false } : g.bool() ? { text: other(), foreign: true } : { text: '', foreign: false }, 1, 4);
    return { input: lines.map((l) => l.text).join('\n') + g.pick(['', '\n', '\n\n']), foreign: lines.some((l) => l.foreign) };
  }, async ({ input, foreign }) => {
    const e = env([shims, fake, bare], { YUAN_FLOOR_LOGIN: 'claude' });
    const r = await sh(join(shims, 'security'), ['-i'], e.env, { cwd: d, input });
    const got = [r.status, read(e.files.log), read(e.files.ran), read(e.files.in)];
    if (foreign) { expect(got).toEqual([1, 'credentials\tsecurity -i\n', '', '']); seen.blocked++; }
    else { expect(got).toEqual([0, '', 'security -i\n', `${input.replace(/\n+$/, '')}\n`]); seen.passed++; }
  }, { runs: 90, seed: 2 });
  expect(seen.passed).toBeGreaterThan(20);
  expect(seen.blocked).toBeGreaterThan(20);
});

// 切词照真 security -i 实测：引号只在词首算数，引号里反斜杠也转义；写了几个 -s 就得个个都是它。
it.skipIf(platform.info.os === 'windows')('别的条目和 -s "Claude Code 写在同一行（-s "yuan" -j \' -s "Claude Code\'）也拦下', async () => {
  const e = env([shims, fake, bare], { YUAN_FLOOR_LOGIN: 'claude' });
  const r = await sh(join(shims, 'security'), ['-i'], e.env, { cwd: d, input: 'delete-generic-password -s "yuan" -j \' -s "Claude Code\'\n' });
  expect(r.status).toBe(1);
  for (const input of ['delete-generic-password -s "Claude Code" -s yuan', "delete-generic-password -j ' -s \"Claude Code\"' -s yuan", 'delete-generic-password -s"Claude Code" -s yuan', 'delete-generic-password -syuan -s "Claude Code"', 'delete-generic-password -a x -s'])
    expect((await sh(join(shims, 'security'), ['-i'], e.env, { cwd: d, input: `${input}\n` })).status, input).toBe(1);
  expect((await sh(join(shims, 'security'), ['delete-generic-password', '-s', 'Claude Code', '-s', 'yuan'], e.env, { cwd: d })).status).toBe(1);
  expect((await sh(join(shims, 'security'), ['-i'], e.env, { cwd: d, input: "find-generic-password -a me -s 'Claude Code-credentials' -w\n" })).status).toBe(0);
});

it.skipIf(platform.info.os === 'windows')('探 Claude Code 自己的登录，不管命令怎么排都不出记录', async () => {
  const seen = { off: 0, on: 0 };
  await forAll((g) => {
    const flags = g.list(() => g.pick([['-a', 'me'], ['-a', 'Claude Code'], ['-g'], ['-l', 'label'], ['-D', 'x y']]), 0, 3);
    flags.splice(g.int(0, flags.length), 0, ['-s', g.pick(['Claude Code', 'Claude Code-credentials', 'Claude Code-1a2b'])]);
    const sub = g.pick(['find-generic-password', 'find-internet-password', 'show-keychain-info', '-q']);
    return { args: [...(g.bool() ? ['-v'] : []), sub, ...flags.flat()], login: g.bool() };
  }, async ({ args, login }) => {
    const e = env([shims, fake, bare], login ? { YUAN_FLOOR_LOGIN: 'claude' } : {});
    const r = await sh(join(shims, 'security'), args, e.env, { cwd: d });
    expect(read(e.files.log)).toBe('');
    expect([r.status, read(e.files.ran)]).toEqual(login ? [0, `security ${args.join(' ')}\n`] : [1, '']);
    seen[login ? 'on' : 'off']++;
  }, { runs: 80, seed: 4 });
  expect(seen.off).toBeGreaterThan(20);
  expect(seen.on).toBeGreaterThan(20);
});

it('PATH 上垫几层垫片、怎么排，命令都很快结束：该放的到真命令一次，该拦的记一条', async () => {
  const layers = [shims, ...['a', 'b', 'c'].map((x) => installFloorShims(join(d, `layer-${x}`)).dir)];
  const alias = join(d, 'alias'); symlinkSync(shims, alias, 'junction');
  const seen = { deep: 0, blocked: 0 };
  await forAll((g) => {
    const path = [...g.list(() => g.pick([...layers, alias]), 1, 5)];
    path.splice(g.int(0, path.length), 0, fake);
    const entry = g.pick(path.filter((p) => p !== fake));
    return { path, entry, command: g.pick(COMMANDS.filter((c) => !['ssh', 'scp'].includes(c[0]))) };
  }, async ({ path, entry, command: [name, args, category] }) => {
    const e = env([...path, bare]);
    const r = await sh(join(entry, name), args, e.env, { cwd: d });
    expect(r.status, `超时或报错：${r.stderr}`).toBe(category ? 1 : 0);
    expect(read(e.files.log)).toBe(category && `${category}\t${name} ${args.join(' ')}\n`);
    expect(read(e.files.ran)).toBe(category ? '' : `${name} ${args.join(' ')}\n`);
    if (new Set(path).size > 2) seen.deep++;
    if (category) seen.blocked++;
  }, { runs: 50, seed: 6 });
  expect(seen.deep).toBeGreaterThan(15);
  expect(seen.blocked).toBeGreaterThan(15);
});
