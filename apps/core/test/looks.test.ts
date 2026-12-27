import { existsSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import type { BotView, Look, MetaResponse } from '@yuan/shared';
import { boot, type Rig } from './conversations-rig.ts';
import { boardClient } from './helpers.ts';

// 自定义头像：挑形状颜色，或者交一张自己的图；元的和 bot 的各记各的，重启还在。
const png = (size = 64) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(size, 7)]);
const upload = (r: Rig, bytes: Buffer) => r.json('/api/looks', 'POST', { data: bytes.toString('base64') });
const metaLook = async (r: Rig) => ((await r.json('/api/meta')).body as MetaResponse).look;
const newBot = async (r: Rig, name: string) => (await r.json('/api/bots', 'POST', { name, role: '岗位' })).body as BotView;
const picked: Look = { shape: 'flap', tint: 'rose' };

it('元的头像：没挑过不给，挑了就在 meta 里，重启还在', async () => {
  const r = await boot();
  expect(await metaLook(r)).toBeUndefined();
  expect(await r.json('/api/settings/look', 'PUT', picked)).toEqual({ status: 200, body: picked });
  expect(await metaLook(r)).toEqual(picked);
  await r.close();
  const again = await boot({ dir: r.dir, fake: r.fake });
  expect(await metaLook(again)).toEqual(picked);
});

it('bot 的头像：到岗就有，改了只动它自己', async () => {
  const r = await boot();
  const a = await newBot(r, '记账'); const b = await newBot(r, '查资料');
  expect(b.look).not.toBeNull();
  expect((await r.json(`/api/bots/${a.id}`, 'PATCH', { look: picked })).body).toMatchObject({ name: '记账', role: '岗位', look: picked });
  expect(((await r.json('/api/bots')).body as { bots: BotView[] }).bots.map(x => [x.name, x.look])).toEqual([['记账', picked], ['查资料', b.look]]);
  // 只改名字，头像不动。
  expect((await r.json(`/api/bots/${a.id}`, 'PATCH', { name: '会计' })).body).toMatchObject({ look: picked });
});

it('到岗发的头像不撞脸，改名、别的 bot 退役都不变；以前没发过的，启动时补上', async () => {
  const r = await boot();
  const names = ['视频运营', '图文运营', '产品调研分析', '揣揣Creator', '日报&选题'];
  for (const name of names) await newBot(r, name);
  const worn = async (rig: Rig) => ((await rig.json('/api/bots')).body as { bots: BotView[] }).bots;
  const dealt = await worn(r);
  expect(dealt[0]?.look).toEqual({ shape: 'shutter', tint: 'mint' });
  expect(new Set(dealt.map(b => (b.look as { tint: string }).tint)).size).toBe(5);
  expect((await r.json(`/api/bots/${(dealt[1] as BotView).id}/retire`, 'POST', {})).status).toBe(204);
  await r.json(`/api/bots/${(dealt[2] as BotView).id}`, 'PATCH', { name: '邮件助理' });
  expect((await worn(r)).map(b => b.look)).toEqual([0, 2, 3, 4].map(i => dealt[i]?.look));
  await r.close();
  const db = new Database(join(r.dir, 'ledger.db')); db.exec('UPDATE bots SET look = NULL'); db.close();
  const again = await worn(await boot({ dir: r.dir, fake: r.fake }));
  expect(new Set(again.map(b => JSON.stringify(b.look))).size).toBe(4);
  expect(again.every(b => b.look)).toBe(true);
});

it('自己的图：交上去拿到名字，原样取得回来，能用在元和 bot 身上', async () => {
  const r = await boot();
  const bytes = png(2 * 1024 * 1024);
  const sent = await upload(r, bytes);
  expect(sent.status).toBe(201);
  const { image } = sent.body as { image: string };
  expect(existsSync(join(r.dir, 'looks', image))).toBe(true);
  // 同一张图再交一次还是同一个名字。
  expect((await upload(r, bytes)).body).toEqual({ image });
  const got = await (await boardClient(r.dir, r.core.port))(`/api/looks/${image}`);
  expect(got.headers.get('content-type')).toBe('image/png');
  expect(Buffer.from(await got.arrayBuffer()).equals(bytes)).toBe(true);
  const bot = await newBot(r, '记账');
  expect((await r.json(`/api/bots/${bot.id}`, 'PATCH', { look: { image } })).body).toMatchObject({ look: { image } });
  await r.json('/api/settings/look', 'PUT', { image });
  expect(await metaLook(r)).toEqual({ image });
});

it('不是 PNG、太大、没有的形状和图名都不收', async () => {
  const r = await boot();
  expect((await upload(r, Buffer.from('<svg onload="x"/>'))).status).toBe(400);
  expect((await r.json('/api/looks', 'POST', { data: '不是 base64' })).status).toBe(400);
  expect((await upload(r, png(3 * 1024 * 1024))).status).toBe(413);
  for (const bad of [{ shape: 'cat', tint: 'rose' }, { shape: 'flap' }, { image: '../ledger.db' }, null]) expect((await r.json('/api/settings/look', 'PUT', bad)).status).toBe(400);
  const bot = await newBot(r, '记账');
  expect((await r.json(`/api/bots/${bot.id}`, 'PATCH', { look: { image: '../ledger.db' } })).status).toBe(400);
  expect((await r.json('/api/looks/0123456789abcdef.png')).status).toBe(404);
  expect((await r.json('/api/looks/..%2Fledger.db')).status).toBe(404);
  expect(await metaLook(r)).toBeUndefined();
});
