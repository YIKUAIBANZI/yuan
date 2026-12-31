// 外部服务和技能归哪个岗：认领了元就不再装，派活时跟着去，归档了回到元手上。
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dump } from 'js-yaml';
import { expect, it } from 'vitest';
import type { BotView } from '@yuan/shared';
import { assign, boot, botReqs, call, createGate, isMain, job, make, replied, route, text, toolsOf, until, type Rig } from './bots-assign-rig.ts';
import { waitFor } from './helpers.ts';

const server = (name: string) => ({ command: process.execPath, args: [fileURLToPath(new URL(`./fakes/${name}.ts`, import.meta.url))] });
async function withMcp() {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-kit-'));
  mkdirSync(join(dir, 'config'));
  writeFileSync(join(dir, 'config/mcp.yaml'), dump({ servers: { mail: server('fake-mcp-server'), notes: server('fake-notes-mcp') } }));
  const r = await boot({ dir });
  await waitFor(async () => ((await r.json('/api/settings/mcp')).body as { servers: { name: string; state: string }[] }).servers.filter((s) => s.state === 'on').length === 2, 15000);
  return r;
}
// 到岗那一轮没收尾就插话，话会并进那一轮，带的还是改分配之前的工具：等它结束再动。
const hire = async (r: Rig, name: string) => {
  const b = await make(r, name);
  await waitFor(() => r.sql("SELECT 1 FROM inbound i JOIN turns t ON t.id=i.turn_id WHERE i.id=? AND t.status<>'running'", `opener:${b.id}`).length > 0, 15000);
  return b;
};
const mcpOf = (body: string) => [...new Set(toolsOf(body).filter((t) => t.startsWith('mcp__')).map((t) => t.split('__')[1]))];
const mainLast = (r: Rig) => r.fake.requests.filter((q) => isMain(q.body)).at(-1)?.body ?? '';

it('认领了的服务：元不再装、名单里看得见；派给它的活带着；归档后还给元', async () => {
  const r = await withMcp(); const R = route(r); const b = await hire(r, '记账');
  R.main.push({ text: '一' }); await r.say('在吗'); await replied(r, '一');
  expect(mcpOf(mainLast(r)).sort()).toEqual(['mail', 'notes']);

  const patched = await r.json(`/api/bots/${b.id}`, 'PATCH', { mcp: ['mail'] });
  expect((patched.body as BotView).mcp).toEqual(['mail']);
  R.main.push(assign(job), { text: '交了' }, { text: '交回' }); R.bot('记账').push({ text: '对完了' });
  await r.say('把账对一遍'); await until(r, (t) => t.status === 'completed'); await replied(r, '交回');
  expect(mcpOf(mainLast(r))).toEqual(['notes']);
  expect(text(mainLast(r))).toContain('外部服务 mail');
  expect(mcpOf(botReqs(r).at(-1)?.body ?? '')).toEqual(['mail']);
  // 干活的手也在，管理类的不在。
  expect(toolsOf(botReqs(r).at(-1)?.body ?? '')).toEqual(expect.arrayContaining(['bash', 'ask_yuan', 'write_file']));
  expect(toolsOf(botReqs(r).at(-1)?.body ?? '')).not.toContain('schedule');

  await r.json(`/api/bots/${b.id}/retire`, 'POST', {});
  R.main.push({ text: '二' }); await r.say('还在吗'); await replied(r, '二');
  expect(mcpOf(mainLast(r)).sort()).toEqual(['mail', 'notes']);
}, 30000);

it('两个专岗共用一个连接器：同时都能用，元等两个都收回才拿回', async () => {
  const r = await withMcp(); const R = route(r);
  const a = await hire(r, '记账'); const b = await hire(r, '调研');
  for (const bot of [a, b]) {
    const patched = await r.json(`/api/bots/${bot.id}`, 'PATCH', { mcp: ['mail'] });
    expect((patched.body as BotView).mcp).toEqual(['mail']);
  }
  // 两边都停在发工具调用之前，等两个请求都到了再一起放行，保证两轮是叠着的。
  const gate = createGate();
  const echo = (word: string) => ({ ...call('mcp__mail__echo', { text: word }), text: '查', pauseAfterChars: 1, gate });
  R.bot('记账').push(echo('记账的信'), { text: '记账查完' });
  R.bot('调研').push(echo('调研的信'), { text: '调研查完' });
  await r.say('查一下邮件', a.conv); await r.say('查一下邮件', b.conv);
  await waitFor(() => botReqs(r, '记账').length === 1 && botReqs(r, '调研').length === 1, 15000);
  gate.release();
  // 发工具调用前说的那个字和结论并在一条回复里。
  await replied(r, '查\n\n记账查完', a.conv); await replied(r, '查\n\n调研查完', b.conv);
  for (const [name, own, other] of [['记账', 'echo: 记账的信', 'echo: 调研的信'], ['调研', 'echo: 调研的信', 'echo: 记账的信']] as const) {
    const [first, second] = botReqs(r, name);
    expect(mcpOf(first?.body ?? '')).toEqual(['mail']);
    expect(text(second?.body ?? '')).toContain(own);
    expect(text(second?.body ?? '')).not.toContain(other);
  }

  const yuan = async (say: string, reply: string) => {
    R.main.push({ text: reply }); await r.say(say); await replied(r, reply);
    return mcpOf(mainLast(r)).sort();
  };
  const botSees = async (bot: BotView, name: string, reply: string) => {
    R.bot(name).push({ text: reply }); await r.say('还在吗', bot.conv); await replied(r, reply, bot.conv);
    return mcpOf(botReqs(r, name).at(-1)?.body ?? '').sort();
  };
  expect(await yuan('你那边呢', '一')).toEqual(['notes']);

  await r.json(`/api/bots/${a.id}`, 'PATCH', { mcp: [] });
  expect(await botSees(b, '调研', '在')).toEqual(['mail']);
  expect(await botSees(a, '记账', '在的')).toEqual(['notes']);
  expect(await yuan('现在呢', '二')).toEqual(['notes']);

  await r.json(`/api/bots/${b.id}`, 'PATCH', { mcp: [] });
  expect(await yuan('再看看', '三')).toEqual(['mail', 'notes']);
}, 30000);

it('没认领的 bot 照旧带没人认领的；没接的服务认领不了', async () => {
  const r = await withMcp(); const R = route(r);
  const a = await hire(r, '记账'); const b = await hire(r, '调研');
  await r.json(`/api/bots/${a.id}`, 'PATCH', { mcp: ['mail'] });
  R.bot('调研').push({ text: '在' }); await r.say('在吗', b.conv); await replied(r, '在', b.conv);
  expect(mcpOf(botReqs(r, '调研').at(-1)?.body ?? '')).toEqual(['notes']);
  expect((await r.json(`/api/bots/${b.id}`, 'PATCH', { mcp: ['没有的'] })).status).toBe(400);
}, 30000);

it('主人一句话就能分：元调 set_bot_kit；给出去的技能元照样列着', async () => {
  const r = await withMcp(); const R = route(r); const b = await hire(r, '记账');
  const skill = join(r.dir, 'skills/对账'); mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, 'SKILL.md'), '---\nname: 对账\ndescription: 逐笔对信用卡流水\n---\n一笔一笔来');
  R.main.push(call('set_bot_kit', { bot: '记账', mcp: ['mail'], skills: ['对账'] }), { text: '分好了' });
  await r.say('邮箱和对账都交给记账'); await replied(r, '分好了');
  const now = ((await r.json('/api/bots')).body as { bots: BotView[] }).bots.find((x) => x.id === b.id);
  expect(now).toMatchObject({ mcp: ['mail'], skills: ['对账'] });
  R.main.push({ text: '好' }); await r.say('嗯，继续说说'); await replied(r, '好');
  expect(text(mainLast(r))).toContain('逐笔对信用卡流水');
  expect(text(mainLast(r))).toContain('技能 对账');

  // 第二个专岗拿同一个服务，不用先从第一个收回。
  const c = await hire(r, '调研');
  R.main.push(call('set_bot_kit', { bot: '调研', mcp: ['mail'] }), { text: '也给了' });
  await r.say('邮箱调研也要用'); await replied(r, '也给了');
  const both = ((await r.json('/api/bots')).body as { bots: BotView[] }).bots;
  expect([b.id, c.id].map((id) => both.find((x) => x.id === id)?.mcp)).toEqual([['mail'], ['mail']]);

  R.main.push(call('set_bot_kit', { bot: '调研', mcp: [] }), { text: '收回了' });
  await r.say('调研的邮箱收回'); await replied(r, '收回了');
  expect(text(mainLast(r))).toContain('外部服务 没单独给');
}, 30000);
