// 外部服务和技能归哪个岗：认领了元就不再装，派活时跟着去，归档了回到元手上。
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dump } from 'js-yaml';
import { expect, it } from 'vitest';
import type { BotView } from '@yuan/shared';
import { assign, boot, botReqs, call, isMain, job, make, replied, route, text, toolsOf, until, type Rig } from './bots-assign-rig.ts';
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
const mcpOf = (body: string) => [...new Set(toolsOf(body).filter((t) => t.startsWith('mcp__')).map((t) => t.split('__')[1]))];
const mainLast = (r: Rig) => r.fake.requests.filter((q) => isMain(q.body)).at(-1)?.body ?? '';

it('认领了的服务：元不再装、名单里看得见；派给它的活带着；归档后还给元', async () => {
  const r = await withMcp(); const R = route(r); const b = await make(r, '记账');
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

it('没认领的 bot 照旧带没人认领的；没接的服务认领不了', async () => {
  const r = await withMcp(); const R = route(r);
  const a = await make(r, '记账'); const b = await make(r, '调研');
  await r.json(`/api/bots/${a.id}`, 'PATCH', { mcp: ['mail'] });
  R.bot('调研').push({ text: '在' }); await r.say('在吗', b.conv); await replied(r, '在', b.conv);
  expect(mcpOf(botReqs(r, '调研').at(-1)?.body ?? '')).toEqual(['notes']);
  expect((await r.json(`/api/bots/${b.id}`, 'PATCH', { mcp: ['没有的'] })).status).toBe(400);
}, 30000);

it('主人一句话就能分：元调 set_bot_kit；给出去的技能不再占元的清单', async () => {
  const r = await withMcp(); const R = route(r); const b = await make(r, '记账');
  const skill = join(r.dir, 'skills/对账'); mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, 'SKILL.md'), '---\nname: 对账\ndescription: 逐笔对信用卡流水\n---\n一笔一笔来');
  R.main.push(call('set_bot_kit', { bot: '记账', mcp: ['mail'], skills: ['对账'] }), { text: '分好了' });
  await r.say('邮箱和对账都交给记账'); await replied(r, '分好了');
  const now = ((await r.json('/api/bots')).body as { bots: BotView[] }).bots.find((x) => x.id === b.id);
  expect(now).toMatchObject({ mcp: ['mail'], skills: ['对账'] });
  R.main.push({ text: '好' }); await r.say('嗯，继续说说'); await replied(r, '好');
  expect(text(mainLast(r))).not.toContain('逐笔对信用卡流水');
  expect(text(mainLast(r))).toContain('技能 对账');
}, 30000);
