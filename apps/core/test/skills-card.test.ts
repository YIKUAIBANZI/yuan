// 照别人写的存技能：元读过再存，摆一张卡给主人点；在 bot 的对话里存的挂给那个 bot。
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { BotView, SkillCard, SkillsResponse } from '@yuan/shared';
import { boot, call, make } from './bots-assign-rig.ts';
import type { Rig } from './bots-assign-rig.ts';
import { waitFor } from './helpers.ts';

const URL = 'https://example.test/post/42';
const draft = { name: '拆解选题', description: '把一篇选题文章拆成步骤', body: '1. 先看标题怎么起\n2. 再看开头三句\n3. 最后列出可借鉴的点' };
const marks = (...basis: string[]) => ({ text: JSON.stringify({ lines: basis.map((b, i) => ({ n: String(i + 1), basis: b })) }) });
const read = () => call('bash', { command: `echo ${URL}` });
const skills = async (r: Rig) => (await r.json('/api/skills')).body as SkillsResponse;
const cardOf = async (r: Rig, n = 1) => { await waitFor(async () => (await r.replies()).length >= n, 15000); return (await r.replies())[n - 1] as unknown as { skill_card?: SkillCard; text: string }; };

it('带 from 但没读过那个网址：不存，回话说先读', async () => {
  const r = await boot();
  r.fake.plan.push(call('propose_skill', { ...draft, from: URL }), { text: '好' });
  await r.say(`照 ${URL} 存成技能`);
  await waitFor(async () => (await r.replies()).length === 1, 15000);
  expect(JSON.stringify(r.fake.requests.at(-1)?.body)).toContain('先读了再存');
  expect(existsSync(join(r.dir, 'skills', '.pending'))).toBe(false);
  expect((await skills(r)).cards).toEqual([]);
});

it('读过再存：进待你定，回复带 skill_card，cards 里是 open；点「学」变 learned，生效', async () => {
  const r = await boot();
  r.fake.plan.push(read(), call('propose_skill', { ...draft, from: URL }), { text: '等你点' });
  await r.say(`照 ${URL} 存成技能`);
  const reply = await cardOf(r);
  expect(reply.skill_card).toMatchObject({ name: '拆解选题', description: draft.description, from: URL });
  const id = reply.skill_card?.id as string;
  let got = await skills(r);
  expect(got.pending.map((p) => p.name)).toEqual(['拆解选题']);
  expect(got.cards).toEqual([{ id, state: 'open' }]);
  expect(got.live.some((s) => s.name === '拆解选题')).toBe(false);

  expect((await r.json('/api/skills/pending/拆解选题/approve', 'POST', {})).status).toBe(200);
  got = await skills(r);
  expect(got.cards).toEqual([{ id, state: 'learned' }]);
  expect(got.live.map((s) => s.name)).toContain('拆解选题');
  expect(got.pending).toEqual([]);
});

it('点「不要」：cards 变 declined，技能不在用', async () => {
  const r = await boot();
  r.fake.plan.push(read(), call('propose_skill', { ...draft, from: URL }), { text: '等你点' });
  await r.say(`照 ${URL} 存成技能`);
  const id = (await cardOf(r)).skill_card?.id as string;
  expect((await r.json('/api/skills/pending/拆解选题/reject', 'POST', {})).status).toBe(200);
  const got = await skills(r);
  expect(got.cards).toEqual([{ id, state: 'declined' }]);
  expect(got.live.some((s) => s.name === '拆解选题')).toBe(false);
});

it('在 bot 的对话里存的技能，挂到那个 bot 的 skills 上', async () => {
  const r = await boot();
  const bot = await make(r, '选题');
  r.fake.plan.push(call('propose_skill', { ...draft, name: '选题复盘' }), marks('owner', 'owner', 'owner'), { text: '存了' });
  await r.say('把复盘的做法存成技能', bot.conv);
  await waitFor(async () => (await r.replies(bot.conv)).length === 1, 15000);
  const bots = ((await r.json('/api/bots')).body as { bots: BotView[] }).bots;
  expect(bots.find((b) => b.id === bot.id)?.skills).toEqual(['选题复盘']);
  expect(readFileSync(join(r.dir, 'skills', '选题复盘', 'SKILL.md'), 'utf8')).toContain('author: yuan');
});

it('在 bot 的对话里照文章存的，点了「学」之后也挂上', async () => {
  const r = await boot();
  const bot = await make(r, '选题');
  r.fake.plan.push(read(), call('propose_skill', { ...draft, from: URL }), { text: '等你点' });
  await r.say(`照 ${URL} 存成技能`, bot.conv);
  await waitFor(async () => (await r.replies(bot.conv)).length === 1, 15000);
  const skillsOf = async () => (((await r.json('/api/bots')).body as { bots: BotView[] }).bots.find((b) => b.id === bot.id) as BotView).skills;
  expect(await skillsOf()).toEqual([]);
  await r.json('/api/skills/pending/拆解选题/approve', 'POST', {});
  expect(await skillsOf()).toEqual(['拆解选题']);
});
