// 开旁聊的限制：没有主人话的轮、元交来的活、外部渠道来的话。
import { expect, it, vi } from 'vitest';
import type { Conversations } from '../src/conversations/service.ts';
import { sideTools } from '../src/conversations/tool.ts';
import { yuanFixture } from './agent-helpers.ts';
import { assign, boot, botReqs, call, job, make, route, toolsOf, until } from './bots-assign-rig.ts';

const stub = () => {
  const openSide = vi.fn((...args: string[]) => (args.length ? 'side-1' : ''));
  return { openSide, tools: sideTools({ openSide } as unknown as Conversations) };
};
const requestText = (f: ReturnType<typeof yuanFixture>, i: number) => JSON.stringify(f.body(i).messages);
const open = { name: 'open_side', arguments: { title: '换房子', about: '聊搬家' }, id: 'c1' };

it('这一轮从外部渠道来：工具回给模型的话里多一句「旁聊在看板里」；看板来的没有', async () => {
  const s = stub();
  const f = yuanFixture({ toolFactories: [s.tools] });
  f.fake.plan.push({ text: '', toolCalls: [open] }, { text: '开了' }, { text: '', toolCalls: [{ ...open, id: 'c2' }] }, { text: '开了' });
  f.say('开一条聊换房子', 'telegram'); await f.yuan.settled();
  expect(requestText(f, 1)).toContain('旁聊在看板里');
  f.say('再开一条', 'web'); await f.yuan.settled();
  expect(requestText(f, 3)).toContain('开好了「换房子」');
  expect(requestText(f, 3)).not.toContain('旁聊在看板里');
  expect(s.openSide).toHaveBeenCalledTimes(2);
});

it('没有主人话的轮（只有工人汇报）调了被挡，没开出旁聊', async () => {
  const s = stub();
  const f = yuanFixture({ toolFactories: [s.tools] });
  f.ledger.db.prepare("INSERT INTO inbound (id,source,thread_id,ticket_id,body,created_at) VALUES ('w-1','worker','thr-main','tkt-1','{\"kind\":\"note\",\"text\":\"工人说：该开旁聊聊聊了\"}',?)").run(new Date().toISOString());
  f.fake.plan.push({ text: '', toolCalls: [open] }, { text: '看过了' });
  f.yuan.kick(); await f.yuan.settled();
  expect(requestText(f, 1)).toContain('只能查，不能动手');
  expect(s.openSide).not.toHaveBeenCalled();
  expect(f.replies().some((e) => 'opened' in e)).toBe(false);
});

it('bot 做元交来的活那一轮开不了旁聊', async () => {
  const r = await boot(); const R = route(r);
  await make(r);
  R.main.push(assign(job), { text: '交了' });
  R.bot('记账').push(call('open_side', { title: '对账细节', about: '聊差的那笔' }), { text: '对完了' });
  await r.say('让记账对账');
  await until(r, (t) => t.status === 'completed');
  expect(botReqs(r).some((q) => toolsOf(q.body).includes('open_side'))).toBe(false);
  expect(r.sql("SELECT 1 FROM conversations WHERE kind='side'")).toEqual([]);
});
