import { mkdirSync, mkdtempSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { CommandResult } from '../src/doctor.ts';
import { plistFile, renderPlist } from '../src/platform/mac/launchd.ts';
import { restartCore, webStale } from '../src/restart.ts';
import type { StopResult } from '../src/stop.ts';
import { platform } from '../src/platform/index.ts';

const LABEL = 'com.banz.yuan-restart-test'; const UID = String(process.getuid?.());
const stopped: StopResult = { exitCode: 0, text: '元已停止' };

// 假 run 只记调用，绝不碰真 launchctl；plutil 一步直接回 plist 里的参数。
function setup({ installed = true, plistData, loaded = true, launchctl = 0, stop = stopped, up = true, web = null, deps = null }: {
  installed?: boolean; plistData?: string; loaded?: boolean; launchctl?: number; stop?: StopResult; up?: boolean; web?: string | null; deps?: { exitCode: number; text: string } | null } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'yuan-restart-home-')); const dataDir = join(home, 'data'); mkdirSync(dataDir);
  const file = plistFile(home, LABEL);
  if (installed) {
    mkdirSync(join(home, 'Library/LaunchAgents'), { recursive: true });
    writeFileSync(file, renderPlist({ label: LABEL, node: '/usr/bin/node', entry: '/opt/yuan/yuan.mjs', dataDir: plistData ?? dataDir, env: { PATH: '/usr/bin', HOME: home } }));
  }
  const calls: string[] = []; const order: string[] = [];
  const run = (command: string, args: string[]): CommandResult => {
    calls.push([command, ...args].join(' '));
    if (command === 'plutil') return { status: 0, stdout: JSON.stringify({ ProgramArguments: ['/usr/bin/node', '/opt/yuan/yuan.mjs', '--data-dir', plistData ?? dataDir, 'start'] }) };
    if (args[0] === 'print') return { status: loaded ? 0 : 113, stdout: '' };
    return { status: launchctl, stdout: launchctl ? 'boom' : '' };
  };
  const go = () => restartCore({ dataDir, home, label: LABEL, run, env: {}, waitMs: 200, pollMs: 10, deps: () => { order.push('deps'); return deps; }, web: () => { order.push('web'); return web; },
    stop: async () => { calls.push('stop'); order.push('stop'); return stop; },
    status: () => { calls.push('status'); return up ? { exitCode: 0, text: '元在跑（进程 4321）' } : { exitCode: 1, text: '元没有在跑' }; } });
  return { go, calls, order, file, dataDir, launchctlCalls: () => calls.filter(c => c.startsWith('launchctl')) };
}

it('restart：没装开机自启，停掉后回前台启动，一次 launchctl 都不调', async () => {
  const t = setup({ installed: false });
  const r = await t.go();
  expect(r.kind).toBe('foreground'); expect(r.text).toContain('元已停止');
  expect(t.calls).toEqual(['stop']);
});
it.skipIf(platform.info.os === 'windows')('restart：装了且 job 已加载，先停再 kickstart，起来后退出 0 并说由 launchd 管着', async () => {
  const t = setup({ loaded: true });
  const r = await t.go();
  expect(r).toMatchObject({ kind: 'done', exitCode: 0 }); expect(r.text).toContain('由 launchd 管着'); expect(r.text).toContain('进程 4321');
  expect(t.launchctlCalls()).toEqual([`launchctl print gui/${UID}/${LABEL}`, `launchctl kickstart gui/${UID}/${LABEL}`]);
  expect(t.calls[0]).toBe('stop');
  expect(t.calls.indexOf('stop')).toBeLessThan(t.calls.findIndex(c => c.startsWith('launchctl')));
});
it.skipIf(platform.info.os === 'windows')('restart：装了但 job 没加载，用 bootstrap 不用 kickstart', async () => {
  const t = setup({ loaded: false });
  const r = await t.go();
  expect(r).toMatchObject({ kind: 'done', exitCode: 0 });
  expect(t.launchctlCalls()).toEqual([`launchctl print gui/${UID}/${LABEL}`, `launchctl bootstrap gui/${UID} ${t.file}`]);
});
it.skipIf(platform.info.os === 'windows')('restart：元本来没在跑，照样交给 launchd 拉起', async () => {
  const t = setup({ stop: { exitCode: 1, text: '元没有在跑（没有运行锁）', idle: true } });
  const r = await t.go();
  expect(r).toMatchObject({ kind: 'done', exitCode: 0 }); expect(r.text).toContain('由 launchd 管着');
  expect(t.launchctlCalls()).toContain(`launchctl kickstart gui/${UID}/${LABEL}`);
});
it('restart：停不下来就原样返回那句话和退出码，不碰 launchctl', async () => {
  const t = setup({ stop: { exitCode: 1, text: '元没有确认停下' } });
  expect(await t.go()).toEqual({ kind: 'done', exitCode: 1, text: '元没有确认停下' });
  expect(t.launchctlCalls()).toEqual([]);
});
it.skipIf(platform.info.os === 'windows')('restart：开机自启管的是别的数据目录，回前台启动，不碰那个 job', async () => {
  const t = setup({ plistData: '/somewhere/else/yuan-data' });
  const r = await t.go();
  expect(r.kind).toBe('foreground'); expect(r.text).toContain('另一份数据目录');
  expect(t.launchctlCalls()).toEqual([]);
});
it.skipIf(platform.info.os === 'windows')('restart：launchctl 自己失败，退出 1 并带上它的输出', async () => {
  const t = setup({ launchctl: 5 });
  const r = await t.go();
  expect(r).toMatchObject({ kind: 'done', exitCode: 1 }); expect(r.text).toContain('boom');
  expect(t.calls).not.toContain('status');
});
it.skipIf(platform.info.os === 'windows')('restart：一直起不来，退出 1 并指向 launchd.err.log', async () => {
  const t = setup({ up: false });
  const r = await t.go();
  expect(r).toMatchObject({ kind: 'done', exitCode: 1 }); expect(r.text).toContain('logs/launchd.err.log'); expect(r.text).not.toContain('由 launchd 管着');
});

it.skipIf(platform.info.os === 'windows')('restart：停之前先构建看板，构建了就在第一行说，退出码照旧', async () => {
  const t = setup({ web: '看板重新构建了' });
  const r = await t.go();
  expect(r).toMatchObject({ kind: 'done', exitCode: 0 });
  expect(r.text.split('\n')[0]).toBe('看板重新构建了');
  expect(r.text).toContain('由 launchd 管着');
  expect(t.order).toEqual(['deps', 'web', 'stop']);
});
it('restart：新依赖没装上就不停正在跑的，退出 1', async () => {
  const t = setup({ deps: { exitCode: 1, text: '新依赖没装上' } });
  expect(await t.go()).toEqual({ kind: 'done', exitCode: 1, text: '新依赖没装上' });
  expect(t.calls).toEqual([]); expect(t.order).toEqual(['deps']);
});
it.skipIf(platform.info.os === 'windows')('restart：看板没构建成照常重启，launchctl 照调，退出 0，那句话留在第一行', async () => {
  const t = setup({ web: '看板没构建成（tsc 报错），沿用上一次的' });
  const r = await t.go();
  expect(r).toMatchObject({ kind: 'done', exitCode: 0 });
  expect(r.text.split('\n')[0]).toBe('看板没构建成（tsc 报错），沿用上一次的');
  expect(t.launchctlCalls()).toContain(`launchctl kickstart gui/${UID}/${LABEL}`);
});
it('restart：不用构建时文字和从前一样，第一行就是停的结果', async () => {
  const t = setup({ web: null });
  const r = await t.go();
  expect(r.text.split('\n')[0]).toBe('元已停止');
  expect(r.text).not.toContain('看板');
});

// 看板要不要重建：全用临时目录，utimes 定时间不睡觉。
function tree(withDist = true) {
  const root = mkdtempSync(join(tmpdir(), 'yuan-webstale-'));
  for (const d of ['apps/web/src', 'apps/web/dist', 'packages/shared/src']) mkdirSync(join(root, d), { recursive: true });
  const at = (f: string, t: number) => utimesSync(join(root, f), t, t);
  writeFileSync(join(root, 'apps/web/src/a.ts'), 'a'); writeFileSync(join(root, 'packages/shared/src/b.ts'), 'b'); writeFileSync(join(root, 'apps/web/index.html'), '<html>');
  if (withDist) writeFileSync(join(root, 'apps/web/dist/index.html'), 'built');
  // 源码都在 1000 秒，产物在 2000 秒：产物最新。
  for (const f of ['apps/web/src/a.ts', 'packages/shared/src/b.ts', 'apps/web/index.html', 'apps/web/src', 'packages/shared/src']) at(f, 1000);
  if (withDist) at('apps/web/dist/index.html', 2000);
  return { root, at };
}
it('webStale：没有 apps/web/src（装给别人的包）不构建', () => {
  const root = mkdtempSync(join(tmpdir(), 'yuan-webstale-'));
  expect(webStale(root)).toBe(false);
});
it('webStale：有源码没有产物要构建；产物比所有源码新不用', () => {
  expect(webStale(tree(false).root)).toBe(true);
  expect(webStale(tree().root)).toBe(false);
});
it('webStale：web 源码、shared 源码、index.html 任一个比产物新就要构建', () => {
  for (const f of ['apps/web/src/a.ts', 'packages/shared/src/b.ts', 'apps/web/index.html']) {
    const t = tree(); expect(webStale(t.root)).toBe(false);
    t.at(f, 3000);
    expect(webStale(t.root), f).toBe(true);
  }
});
it('webStale：删了源码里的文件（目录时间变新）也要构建', () => {
  const t = tree(); expect(webStale(t.root)).toBe(false);
  unlinkSync(join(t.root, 'apps/web/src/a.ts'));
  t.at('apps/web/src', 3000);
  expect(webStale(t.root)).toBe(true);
});
