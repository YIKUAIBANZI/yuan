import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { expect, it } from 'vitest';
import type { AccessCard, AccessResponse } from '@yuan/shared';
import { canRead, canWrite, resolveHands } from '../src/agent/hands/paths.ts';
import { loadConfig, watchdogSchema } from '../src/config.ts';
import { Ledger } from '../src/ledger/db.ts';
import type { SettingsDeps } from '../src/settings/http.ts';
import { fakeDesktop } from '../src/platform/fake.ts';
import { mountAccess } from '../src/settings/access.ts';
import { undoChange } from '../src/settings/changes.ts';
import { applySettings, type Live } from '../src/settings/store.ts';
import { repoPush, workersSchema } from '../src/workers/registry.ts';
import { validateRepo } from '../src/workers/worktree.ts';
import { testConfig } from './helpers.ts';
import { platform } from '../src/platform/index.ts';

function gitRepo(path: string) {
  mkdirSync(path, { recursive: true });
  execFileSync('git', ['init', '-q', path]);
  execFileSync('git', ['-C', path, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x']);
}

// 默认开着沙盒：原有用例测的是开着时的三格阶梯；关着的单独写。
function setup(mac = fakeDesktop(), sandbox = true) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-access-')));
  const home = join(root, 'home'); const dataDir = join(root, 'data');
  for (const d of ['Desktop', 'Documents', 'Downloads', 'notes', '.ssh', 'Library/Keys']) mkdirSync(join(home, d), { recursive: true });
  gitRepo(join(home, 'code/yuan'));
  testConfig(dataDir, 'http://127.0.0.1:9');
  const yamlWorkers = { workers: {}, bash_allow: [], sandbox };
  const live = (): Live => ({ config: loadConfig(join(dataDir, 'config/yuan.yaml')), workers: workersSchema.parse(yamlWorkers), watchdog: watchdogSchema.parse({}) });
  const ledger = new Ledger(dataDir);
  const deps = { dataDir, ledger, live: live(), env: { HOME: home }, desktop: mac, emit: () => {} } as unknown as SettingsDeps;
  const app = new Hono(); mountAccess(app, deps);
  const send = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(`/api/settings/access${path}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body !== undefined && { body: JSON.stringify(body) }) });
    return { status: res.status, body: res.status === 204 ? null : await res.json() as AccessResponse & { error?: string } };
  };
  const hands = () => resolveHands(dataDir, deps.live.config, home);
  return { root, home, dataDir, ledger, deps, live, send, hands, mac };
}
const card = (r: { body: AccessResponse | null }, path: string): AccessCard | undefined => r.body?.cards.find((c) => c.path === path);

it.skipIf(!platform.info.can.sandbox)('加一个文件夹：元能看不能写；点到「改」能写；点回「看」又不能写', async () => {
  const t = setup(); const notes = join(t.home, 'notes'); const file = join(notes, 'a.md');
  expect(canRead(t.hands(), file)).toBe(false);
  const added = await t.send('POST', '', { path: notes });
  expect(added.status).toBe(200);
  expect(card(added, notes)).toMatchObject({ label: '~/notes', kind: 'folder', level: 'read', steps: [{ id: 'read', label: '只读' }, { id: 'write', label: '可修改' }] });
  expect(canRead(t.hands(), file)).toBe(true); expect(canWrite(t.hands(), file)).toBe(false);
  expect(card(await t.send('PUT', '/level', { path: notes, level: 'write' }), notes)?.level).toBe('write');
  expect(canWrite(t.hands(), file)).toBe(true);
  expect(card(await t.send('PUT', '/level', { path: notes, level: 'read' }), notes)?.level).toBe('read');
  expect(canRead(t.hands(), file)).toBe(true); expect(canWrite(t.hands(), file)).toBe(false);
  // 再加一次不报错，也不多出一张。
  const again = await t.send('POST', '', { path: notes });
  expect(again.status).toBe(200); expect(again.body?.cards.filter((c) => c.path === notes)).toHaveLength(1);
});

it.skipIf(!platform.info.can.sandbox)('仓库：「改」写进 hands.write，「推」再加推送不用问，降回「改」又要问，降回「看」写权限也撤', async () => {
  const t = setup(); const repo = join(t.home, 'code/yuan'); const readme = join(repo, 'README.md');
  expect(card(await t.send('POST', '', { path: repo }), repo)).toMatchObject({ kind: 'repo', level: 'read', steps: [{ id: 'read' }, { id: 'write' }, { id: 'push', label: '可推送' }] });
  expect(validateRepo(repo)).toBe(repo);
  expect(canRead(t.hands(), readme)).toBe(true); expect(canWrite(t.hands(), readme)).toBe(false);
  expect(card(await t.send('PUT', '/level', { path: repo, level: 'write' }), repo)?.level).toBe('write');
  expect(t.deps.live.config.hands.write).toEqual([repo]); expect(canWrite(t.hands(), readme)).toBe(true);
  expect(repoPush(t.deps.live.workers, repo).preapprove).toBe(false);
  expect(card(await t.send('PUT', '/level', { path: repo, level: 'push' }), repo)?.level).toBe('push');
  expect(t.deps.live.config.hands.write).toEqual([repo]);
  expect(repoPush(t.deps.live.workers, repo)).toEqual({ remote: 'origin', preapprove: true });
  expect(card(await t.send('PUT', '/level', { path: repo, level: 'write' }), repo)?.level).toBe('write');
  expect(repoPush(t.deps.live.workers, repo).preapprove).toBe(false);
  expect(t.deps.live.config.hands.write).toEqual([repo]);
  await t.send('PUT', '/level', { path: repo, level: 'push' });
  expect(card(await t.send('PUT', '/level', { path: repo, level: 'read' }), repo)?.level).toBe('read');
  expect(t.deps.live.config.hands.write).toEqual([]); expect(repoPush(t.deps.live.workers, repo).preapprove).toBe(false);
  expect(canWrite(t.hands(), readme)).toBe(false); expect(canRead(t.hands(), readme)).toBe(true);
  // 放仓库的那层是 repos：两格。
  const code = join(t.home, 'code');
  expect(card(await t.send('POST', '', { path: code }), code)).toMatchObject({ kind: 'repos', steps: [{ id: 'read' }, { id: 'write' }] });
});

it('普通文件夹点「推」被拒', async () => {
  const t = setup(); const notes = join(t.home, 'notes');
  await t.send('POST', '', { path: notes });
  expect(await t.send('PUT', '/level', { path: notes, level: 'push' })).toMatchObject({ status: 400, body: { error: '只有仓库能推送' } });
  expect(t.deps.live.workers.push).toEqual({});
});

it('密钥、登录信息、家目录本身和元的数据目录加不进来', async () => {
  const t = setup();
  for (const path of [join(t.home, '.ssh'), join(t.home, 'Library/Keys')]) {
    expect(await t.send('POST', '', { path })).toMatchObject({ status: 400, body: { error: '此处存有密钥和登录信息，不能授权' } });
  }
  for (const path of [t.home, '/', t.dataDir, join(t.dataDir, 'workspace'), join(t.home, 'nope')]) expect((await t.send('POST', '', { path })).status).toBe(400);
  expect(t.deps.live.config.hands.read).toEqual([]);
});

it.skipIf(!platform.info.can.sandbox)('重启后还在；yaml 里留着旧的 repo_roots 照常启动，页面不列它', async () => {
  const t = setup(); const notes = join(t.home, 'notes'); const repo = join(t.home, 'code/yuan'); const old = join(t.root, 'old');
  mkdirSync(old, { recursive: true });
  await t.send('POST', '', { path: notes }); await t.send('PUT', '/level', { path: notes, level: 'write' });
  await t.send('POST', '', { path: repo }); await t.send('PUT', '/level', { path: repo, level: 'push' });
  const before = (await t.send('GET', '')).body;
  const fresh = t.live(); applySettings(t.ledger, fresh); t.deps.live = fresh;
  expect((await t.send('GET', '')).body).toEqual(before);
  expect(canWrite(t.hands(), join(notes, 'a.md'))).toBe(true);
  expect(repoPush(fresh.workers, repo).preapprove).toBe(true);
  await t.send('POST', '/remove', { path: repo });
  expect(fresh.workers.push).toEqual({}); expect(fresh.config.hands.read).toEqual([notes]); expect(fresh.config.hands.write).toEqual([notes]);
  // 旧 yaml 里的 repo_roots 被丢掉，不进页面。
  const legacy = workersSchema.parse({ repo_roots: [old], workers: {}, bash_allow: [], sandbox: true });
  t.deps.live = { ...fresh, workers: legacy };
  expect(card(await t.send('GET', ''), old)).toBeUndefined();
});

it.skipIf(!platform.info.can.sandbox)('拖进来：同名的两个里留下里面东西对得上的；对不上就弹面板让主人选', async () => {
  const mac = fakeDesktop({ picks: [null] });
  const t = setup(mac);
  const a = join(t.home, 'Documents/proj'); const b = join(t.home, 'Desktop/x/proj');
  mkdirSync(a, { recursive: true }); mkdirSync(b, { recursive: true }); writeFileSync(join(b, 'plan.md'), '');
  Object.assign(mac.folders, { find: async (name: string) => (name === 'proj' ? [a, b] : []) });
  const dropped = await t.send('POST', '/drop', { name: 'proj', children: ['plan.md'] });
  expect(card(dropped, b)?.label).toBe('~/Desktop/x/proj'); expect(card(dropped, a)).toBeUndefined();
  // 两个都对不上：走面板，主人取消就什么都不加。
  expect(await t.send('POST', '/drop', { name: 'proj', children: ['other.md'] })).toEqual({ status: 204, body: null });
  expect(t.deps.live.config.hands.read).toEqual([b]);
});

it.skipIf(!platform.info.can.sandbox)('面板里选了就加，取消回 204', async () => {
  const t = setup(fakeDesktop({ picks: [null] }));
  expect((await t.send('POST', '/pick')).status).toBe(204);
  const t2 = setup(); const notes = join(t2.home, 'notes');
  Object.assign(t2.mac.folders, { pick: async () => notes });
  expect(card(await t2.send('POST', '/pick'), notes)?.level).toBe('read');
});

it.skipIf(!platform.info.can.sandbox)('自带的拿不掉、最低是「看」；工作区始终可修改，阶梯动不了', async () => {
  const t = setup(); const desktop = join(t.home, 'Desktop'); const workspace = join(t.dataDir, 'workspace');
  const list = (await t.send('GET', '')).body;
  expect(list?.cards.map((c) => c.label)).toEqual(['~/Desktop', '~/Documents', '~/Downloads', workspace]);
  expect(card({ body: list }, desktop)).toMatchObject({ builtin: true, level: 'read' });
  expect(card({ body: list }, workspace)).toMatchObject({ locked: true, level: 'write' });
  expect(await t.send('POST', '/remove', { path: desktop })).toMatchObject({ status: 400 });
  expect(await t.send('POST', '/remove', { path: workspace })).toMatchObject({ status: 400 });
  expect(await t.send('PUT', '/level', { path: workspace, level: 'read' })).toMatchObject({ status: 400 });
  // 桌面能升到「改」，降回「看」后不往 hands.read 里塞自带的。
  await t.send('PUT', '/level', { path: desktop, level: 'write' });
  expect(canWrite(t.hands(), join(desktop, 'a.md'))).toBe(true);
  await t.send('PUT', '/level', { path: desktop, level: 'read' });
  expect(t.deps.live.config.hands).toEqual({ read: [], write: [] });
});

it.skipIf(!platform.info.can.sandbox)('不在了的路径照样列出来，能拿掉', async () => {
  const t = setup(); const gone = join(t.root, 'gone');
  t.deps.live.config.hands.write.push(gone);
  expect(card(await t.send('GET', ''), gone)).toMatchObject({ missing: true });
  await t.send('POST', '/remove', { path: gone });
  expect(t.deps.live.config.hands.write).toEqual([]);
});

it.skipIf(!platform.info.can.sandbox)('上一层已经是「改」时，里面的仓库卡照实亮到「改」，降不下去', async () => {
  const t = setup(); const code = join(t.home, 'code'); const repo = join(code, 'yuan');
  await t.send('POST', '', { path: code });
  expect(card(await t.send('PUT', '/level', { path: code, level: 'write' }), code)).toMatchObject({ kind: 'repos', level: 'write' });
  expect(card(await t.send('POST', '', { path: repo }), repo)?.level).toBe('write');
  const lowered = await t.send('PUT', '/level', { path: repo, level: 'read' });
  expect(lowered.status).toBe(400);
  expect(lowered.body?.error).toContain('code');
  // 往上到「推」不受影响。
  expect(card(await t.send('PUT', '/level', { path: repo, level: 'push' }), repo)?.level).toBe('push');
});

const off = () => setup(fakeDesktop(), false);
const flow = (t: ReturnType<typeof setup>) => t.ledger.db.prepare("SELECT key, before, after FROM setting_changes WHERE key = 'workers.sandbox' ORDER BY id").all() as { key: string; before: string | null; after: string }[];

it('沙盒关着：页面只列仓库，仓库只有「推」一格，放仓库的那层不列', async () => {
  const t = off(); const repo = join(t.home, 'code/yuan'); const code = join(t.home, 'code');
  const list = await t.send('GET', '');
  expect(list.body?.sandbox).toBe(false);
  expect(list.body?.cards).toEqual([]);
  expect(card(await t.send('POST', '', { path: repo }), repo)).toMatchObject({ kind: 'repo', steps: [{ id: 'push', label: '可推送' }] });
  expect(await t.send('POST', '', { path: code })).toMatchObject({ status: 400, body: { error: '沙盒关着，这里只列仓库' } });
  const after = await t.send('GET', '');
  expect(after.body?.cards.map((c) => c.kind)).toEqual(['repo']);
  expect(card(after, code)).toBeUndefined();
});

it('沙盒关着：仓库只分「推」和「看」；新加的记在 hands.read；推预批并进 hands.write，看只撤预批；设「改」400', async () => {
  const t = off(); const repo = join(t.home, 'code/yuan');
  expect(card(await t.send('POST', '', { path: repo }), repo)).toMatchObject({ level: 'read', steps: [{ id: 'push' }] });
  expect(t.deps.live.config.hands.read).toEqual([repo]); expect(t.deps.live.config.hands.write).toEqual([]);
  expect(validateRepo(repo)).toBe(repo);

  expect(card(await t.send('PUT', '/level', { path: repo, level: 'push' }), repo)?.level).toBe('push');
  expect(t.deps.live.config.hands.write).toEqual([repo]);
  expect(repoPush(t.deps.live.workers, repo).preapprove).toBe(true);

  const read = [...t.deps.live.config.hands.read]; const write = [...t.deps.live.config.hands.write];
  const back = await t.send('PUT', '/level', { path: repo, level: 'read' });
  expect(back.status).toBe(200);
  expect(card(back, repo)).toMatchObject({ level: 'read', steps: [{ id: 'push' }] });
  expect(repoPush(t.deps.live.workers, repo).preapprove).toBe(false);
  expect(t.deps.live.config.hands.read).toEqual(read); expect(t.deps.live.config.hands.write).toEqual(write);

  const w = await t.send('PUT', '/level', { path: repo, level: 'write' });
  expect(w.status).toBe(400); expect(w.body?.error).toBe('只有仓库能推送');

  if (!platform.info.can.sandbox) return; // 只有 Mac 打得开沙盒。
  // 打开沙盒：它还在 hands.write 里，回到「改」，三格。
  const on = await t.send('PUT', '/sandbox', { on: true });
  expect(card(on, repo)).toMatchObject({ level: 'write' });
  expect(card(on, repo)?.steps.map((s) => s.id)).toEqual(['read', 'write', 'push']);
});

it('沙盒关着：没预批的仓库是「看」，不论 hands.write 里有没有', async () => {
  const t = off(); const repo = join(t.home, 'code/yuan');
  t.deps.live.config.hands.write.push(repo);
  expect(card(await t.send('GET', ''), repo)).toMatchObject({ kind: 'repo', level: 'read', steps: [{ id: 'push' }] });
});

it('沙盒关着加普通文件夹：照存进 hands.read，但回 400 和那句话，再加不重复', async () => {
  const t = off(); const notes = join(t.home, 'notes');
  expect(await t.send('POST', '', { path: notes })).toMatchObject({ status: 400, body: { error: '沙盒关着，这里只列仓库' } });
  expect(t.deps.live.config.hands.read).toEqual([notes]);
  expect(await t.send('POST', '', { path: notes })).toMatchObject({ status: 400, body: { error: '沙盒关着，这里只列仓库' } });
  expect(t.deps.live.config.hands.read).toEqual([notes]);
  expect((await t.send('GET', '')).body?.cards).toEqual([]);
});

it.skipIf(!platform.info.can.sandbox)('开关：打开后三格和文件夹卡回来，原有的 hands 原样；关上回两格；没变不记流水；体不对 400', async () => {
  const t = off(); const repo = join(t.home, 'code/yuan'); const notes = join(t.home, 'notes');
  await t.send('POST', '', { path: notes });
  await t.send('POST', '', { path: repo });
  t.deps.live.config.hands.write.push(join(t.home, 'Documents'));
  const read = [...t.deps.live.config.hands.read]; const write = [...t.deps.live.config.hands.write];

  const on = await t.send('PUT', '/sandbox', { on: true });
  expect(on.status).toBe(200); expect(on.body?.sandbox).toBe(true);
  expect(t.deps.live.workers.sandbox).toBe(true);
  expect(card(on, repo)?.steps.map((s) => s.id)).toEqual(['read', 'write', 'push']);
  expect(card(on, notes)).toMatchObject({ kind: 'folder', level: 'read', steps: [{ id: 'read' }, { id: 'write' }] });
  expect(card(on, join(t.home, 'Documents'))?.level).toBe('write');
  expect(t.deps.live.config.hands.read).toEqual(read); expect(t.deps.live.config.hands.write).toEqual(write);

  const back = await t.send('PUT', '/sandbox', { on: false });
  expect(back.body?.sandbox).toBe(false); expect(t.deps.live.workers.sandbox).toBe(false);
  expect(card(back, repo)?.steps.map((s) => s.id)).toEqual(['push']);
  expect(back.body?.cards.every((c) => c.kind !== 'folder')).toBe(true);
  expect(t.deps.live.config.hands.read).toEqual(read); expect(t.deps.live.config.hands.write).toEqual(write);

  expect(flow(t)).toHaveLength(2);
  await t.send('PUT', '/sandbox', { on: false });
  expect(flow(t)).toHaveLength(2);
  for (const bad of [{}, { on: 'yes' }, { on: true, x: 1 }]) expect((await t.send('PUT', '/sandbox', bad)).status).toBe(400);
  expect(t.deps.live.workers.sandbox).toBe(false);
});

it.skipIf(!platform.info.can.sandbox)('开关改动记一条流水，before 是改之前实际生效的值；撤销后生效值恢复', async () => {
  const t = off();
  await t.send('PUT', '/sandbox', { on: true });
  expect(flow(t)).toEqual([{ key: 'workers.sandbox', before: 'false', after: 'true' }]);
  await t.send('PUT', '/sandbox', { on: false });
  expect(flow(t).map((r) => [r.before, r.after])).toEqual([['false', 'true'], ['true', 'false']]);
  await t.send('PUT', '/sandbox', { on: true });
  const id = (t.ledger.db.prepare("SELECT max(id) AS id FROM setting_changes WHERE key = 'workers.sandbox'").get() as { id: number }).id;
  expect(undoChange(t.deps, id)).not.toBeNull();
  expect(t.deps.live.workers.sandbox).toBe(false);
  expect((await t.send('GET', '')).body?.sandbox).toBe(false);
  // 重启后还是撤销后的值。
  const fresh = t.live(); applySettings(t.ledger, fresh);
  expect(fresh.workers.sandbox).toBe(false);
});
