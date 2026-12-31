// 专岗的资料文件夹：默认在哪、主人指别处、改名时跟不跟、打开，以及它和元各自看到什么。
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { BotFolder, BotView } from '@yuan/shared';
import { boot, botReqs, call, mainReqs, make, replied, route, type Rig } from './bots-assign-rig.ts';

// 打开文件夹换成假的：测试里绝不能真的弹访达。
const openFolder = vi.hoisted(() => vi.fn<(path: string) => Promise<void>>(async () => {}));
vi.mock('../src/platform/fake.ts', async (original) => {
  const actual = await original<typeof import('../src/platform/fake.ts')>();
  return { ...actual, fakeDesktop: () => { const desktop = actual.fakeDesktop(); return { ...desktop, open: { ...desktop.open, folder: openFolder } }; } };
});

const bots = (r: Rig) => join(realpathSync(r.dir), 'workspace', 'bots');
const patch = async (r: Rig, id: string, body: object) => {
  const res = await r.json(`/api/bots/${id}`, 'PATCH', body);
  return { status: res.status, folder: (res.body as BotView).folder as BotFolder | undefined };
};
const elsewhere = () => realpathSync(mkdtempSync(join(tmpdir(), 'yuan-folder-')));
const system = (body: string) => (JSON.parse(body) as { messages: { content: string }[] }).messages[0]?.content ?? '';

it('默认在 workspace/bots/名字；能指到已有的文件夹，指不存在的回 400，null 回默认', async () => {
  const r = await boot(); const b = await make(r, '记账'); const dir = elsewhere();
  expect(b.folder).toMatchObject({ path: join(bots(r), '记账'), custom: false });
  expect((await patch(r, b.id, { folder: dir })).folder).toMatchObject({ path: dir, custom: true });
  expect((await patch(r, b.id, { folder: join(dir, '没有') })).status).toBe(400);
  expect((await patch(r, b.id, {})).folder).toMatchObject({ path: dir, custom: true });
  expect((await patch(r, b.id, { folder: null })).folder).toMatchObject({ path: join(bots(r), '记账'), custom: false });
  rmSync(dir, { recursive: true });
});

it('改名：默认目录里还没东西就跟着新名字走，已经建了就留在原处', async () => {
  const r = await boot(); const b = await make(r, '记账');
  expect((await patch(r, b.id, { name: '会计' })).folder).toMatchObject({ path: join(bots(r), '会计'), custom: false });
  mkdirSync(join(bots(r), '会计'), { recursive: true });
  expect((await patch(r, b.id, { name: '出纳' })).folder).toMatchObject({ path: join(bots(r), '会计'), custom: true });
});

it('打开：默认目录没有就先建；指过的那个不在了回 404', async () => {
  const r = await boot(); const b = await make(r, '记账'); const path = join(bots(r), '记账');
  expect((await r.json(`/api/bots/${b.id}/folder`, 'POST', {})).status).toBe(204);
  expect(existsSync(path)).toBe(true);
  expect(openFolder).toHaveBeenLastCalledWith(path);
  const dir = elsewhere(); await patch(r, b.id, { folder: dir }); rmSync(dir, { recursive: true });
  openFolder.mockClear();
  expect((await r.json(`/api/bots/${b.id}/folder`, 'POST', {})).status).toBe(404);
  expect(openFolder).not.toHaveBeenCalled();
});

it('专岗知道自己的资料文件夹在哪，连着两轮不变段一字不差；元的名单只写指过别处的', async () => {
  const r = await boot(); const R = route(r); const b = await make(r, '记账'); await make(r, '写作');
  R.bot('记账').push({ text: '一' }, { text: '二' });
  await r.say('在吗', b.conv); await replied(r, '一', b.conv);
  await r.say('还在吗', b.conv); await replied(r, '二', b.conv);
  const [one, two] = botReqs(r).map((q) => system(q.body));
  expect(one).toContain(`资料文件夹：${join(bots(r), '记账')}`);
  expect(two).toBe(one);

  const dir = elsewhere();
  R.main.push(call('set_bot_kit', { bot: '记账', folder: dir }), { text: '改了' }, { text: '好' });
  await r.say('记账的资料在那个文件夹'); await replied(r, '改了');
  await r.say('好的'); await replied(r, '好');
  const roster = mainReqs(r).at(-1) ?? '';
  expect(roster.match(/- 记账：.*/)?.[0]).toContain(`资料在 ${dir}`);
  expect(roster.match(/- 写作：.*/)?.[0]).not.toContain('资料在');
  rmSync(dir, { recursive: true });
});
