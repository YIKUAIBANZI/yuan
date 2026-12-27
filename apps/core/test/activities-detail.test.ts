// 点开一件：步骤详情、岗位说明版本；翻页；有这张表以前的轮。
import { expect, it, vi } from 'vitest';
import type { ActivitiesResponse, ActivityDetail } from '@yuan/shared';
import { activityDetail, listActivities } from '../src/activities/view.ts';
import { yuanFixture } from './agent-helpers.ts';
import { boot, call, make, replied, route } from './bots-assign-rig.ts';
import type { Rig } from './bots-assign-rig.ts';
import { present } from './helpers.ts';

vi.setConfig({ testTimeout: 60_000 });
const bash = (command: string) => ({ text: '', toolCalls: [{ name: 'bash', arguments: { command } }] });
const LONG = 'echo 开头一行; for i in $(seq 1 6000); do echo "line $i"; done; echo 真正的原因在末尾';

it('没成的步骤留得住长输出的尾巴，成的截到 2KB，参数按「——」取得出', async () => {
  const f = yuanFixture();
  f.fake.plan.push(bash(`${LONG} >&2; exit 3`), bash(LONG), { text: '看过了' }); f.say('跑两下'); await f.yuan.settled();
  const [bad, good] = present(present(activityDetail(f.ledger, present(listActivities(f.ledger, 'main').items[0]).id)).rounds[0]).steps;
  expect(bad).toMatchObject({ status: 'failed' });
  expect(good).toMatchObject({ status: 'done' });
  expect(present(bad).detail).toContain('真正的原因在末尾');
  expect(Buffer.byteLength(present(bad).detail)).toBeGreaterThan(2048);
  expect(Buffer.byteLength(present(bad).detail)).toBeLessThanOrEqual(16 * 1024);
  expect(Buffer.byteLength(present(good).detail)).toBeLessThanOrEqual(2048);
  for (const s of [present(bad), present(good)]) expect(s.detail.split('\n——\n')[0]).toContain('seq 1 6000');
});

it('35 件分两页，不漏不重，只聊天的不占位', async () => {
  const f = yuanFixture();
  for (let i = 0; i < 35; i++) {
    f.fake.plan.push({ text: 'NO_REPLY' }); f.tick(`第${i}件`, '看一眼'); await f.yuan.settled();
    if (i % 5 === 0) { f.fake.plan.push({ text: '嗯' }); f.say(`闲聊${i}`); await f.yuan.settled(); }
  }
  const one = listActivities(f.ledger, 'main');
  expect(one.items).toHaveLength(30);
  expect(one.next).not.toBeNull();
  const two = listActivities(f.ledger, 'main', present(one.next));
  expect(two.items).toHaveLength(5);
  expect(two.next).toBeNull();
  expect([...one.items, ...two.items].map((i) => i.title)).toEqual(Array.from({ length: 35 }, (_, i) => `第${34 - i}件`));
});

it('有这张表以前的轮也能列、能打开', async () => {
  const f = yuanFixture();
  f.fake.plan.push(bash('echo ok'), { text: '看过了' }); f.say('以前办的事。后面一句'); await f.yuan.settled();
  f.ledger.db.prepare('DELETE FROM activities').run();
  const { items } = listActivities(f.ledger, 'main');
  expect(items).toMatchObject([{ title: '运行了 1 条命令', state: 'replied', result: null }]);
  expect(activityDetail(f.ledger, present(items[0]).id)).toMatchObject({ role: null, rounds: [{ said: '以前办的事。后面一句', steps: [{ status: 'done' }] }] });
});

const botWork = async (r: Rig, R: ReturnType<typeof route>, conv: string, say: string) => {
  R.bot('记账').push({ ...call('bash', { command: 'echo ok' }) }, { text: `${say}好了` });
  await r.say(say, conv); await replied(r, `${say}好了`, conv); await r.idle(conv);
  return present(((await r.json(`/api/activities?conv=${conv}`)).body as ActivitiesResponse).items[0]).id;
};
const role = async (r: Rig, id: string) => ((await r.json(`/api/activities/${id}`)).body as ActivityDetail).role;

it('改了岗位说明再做一件：两件版本不同，latest 相同', async () => {
  const r = await boot(); const R = route(r);
  const bot = await make(r);
  const before = await botWork(r, R, bot.conv, '第一件');
  const v1 = present(await role(r, before));
  expect(v1.version).toBe(v1.latest);
  expect((await r.json(`/api/bots/${bot.id}`, 'PATCH', { role: '新的岗位。' })).status).toBe(200);
  // 改了还没开过轮，旧那件已经看得出不是最新的。
  expect(present(await role(r, before)).latest).toBeGreaterThan(v1.version);
  const after = await botWork(r, R, bot.conv, '第二件');
  const [old, now] = [present(await role(r, before)), present(await role(r, after))];
  expect(old.version).toBe(v1.version);
  expect(now.version).toBeGreaterThan(old.version);
  expect(old.latest).toBe(now.latest);
  expect(now.version).toBe(now.latest);
});
