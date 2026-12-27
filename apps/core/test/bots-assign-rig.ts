// 元派活给 bot 的测试共用：元和 bot 的请求会交错，剧本按请求分流。
import { expect } from 'vitest';
import type { BotView, MessagesResponse, TaskView } from '@yuan/shared';
import { boot, type Rig } from './conversations-rig.ts';
import type { FakeStep } from './fakes/fake-llm.ts';
import { waitFor } from './helpers.ts';

export { boot, type Rig };
export { createGate } from './fakes/fake-llm.ts';

type Wire = { messages: { role: string; content: unknown }[]; tools?: { function: { name: string } }[] };
export const text = (body: string) => (JSON.parse(body) as Wire).messages.map((m) => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n');
export const toolsOf = (body: string) => ((JSON.parse(body) as Wire).tools ?? []).map((t) => t.function.name);
// 工具表里有 assign_bot 的是元（主线和元的旁聊）；系统提示里有「你现在是「名字」」的是那个 bot。
export const isMain = (body: string) => body.includes('"assign_bot"');
export const isBot = (name: string) => (body: string) => body.includes(`你现在是「${name}」`);

/** 主线和各 bot 各一条剧本：并发的请求按系统提示分流，其余走 r.fake.plan。 */
export function route(r: Rig) {
  const main: FakeStep[] = []; const bots = new Map<string, FakeStep[]>();
  const orig = r.fake.plan.shift.bind(r.fake.plan);
  r.fake.plan.shift = () => {
    const body = r.fake.requests.at(-1)?.body ?? '';
    if (isMain(body)) return main.shift() ?? {};
    for (const [name, q] of bots) if (isBot(name)(body)) return q.shift() ?? {};
    return orig();
  };
  const bot = (name: string) => { let q = bots.get(name); if (!q) { q = []; bots.set(name, q); } return q; };
  return { main, bot };
}

// 调工具的那一步要写 text: ''，不然假模型会多吐一句「本地回复」。
export const call = (name: string, args: Record<string, unknown>): FakeStep => ({ text: '', toolCalls: [{ name, arguments: args, id: `c-${Math.random()}` }] });
export const assign = (args: Record<string, unknown>) => call('assign_bot', args);
export const job = { bot: '记账', title: '对账', goal: '把十一月的账对一遍', deliverable: '一份差额清单', acceptance: ['列出每笔差额'], context: '只看信用卡' };

// 建 bot 不给技能会吃掉剧本里一条（挑技能那次调用），先垫一条空的。
export const make = async (r: Rig, name = '记账') => { r.fake.plan.push({ text: '[]' }); return (await r.json('/api/bots', 'POST', { name, role: `${name}的岗位。` })).body as BotView; };
export const tasks = async (r: Rig) => ((await r.json('/api/tasks')).body as { tasks: TaskView[] }).tasks;
export const task = async (r: Rig, title = '对账') => (await tasks(r)).find((t) => t.title === title);
export const until = (r: Rig, f: (t: TaskView) => boolean, title = '对账') => waitFor(async () => { const t = await task(r, title); return !!t && f(t); }, 15000);
export const mainReqs = (r: Rig) => r.fake.requests.filter((q) => isMain(q.body)).map((q) => text(q.body));
export const botReqs = (r: Rig, name = '记账') => r.fake.requests.filter((q) => isBot(name)(q.body));
export const page = async (r: Rig, q: string) => (await r.json(`/api/messages?${q}`)).body as MessagesResponse;
export const status = async (r: Rig, conv: string) => (await r.json(`/api/agent/status?conv=${conv}`)).body as { state: string; doing: string | null };
export const sends = (r: Rig) => r.sql<{ payload: string }>("SELECT payload FROM effects WHERE kind='channel_send' ORDER BY rowid").map((e) => JSON.parse(e.payload) as { via: string; text: string; files?: string[]; proactive?: boolean });
export const viaTelegram = async (r: Rig) => expect((await r.json('/api/settings/notify/channels', 'PUT', { order: ['telegram'] })).status).toBe(200);
export const replied = (r: Rig, say: string, conv?: string) => waitFor(async () => (await r.replies(conv)).some((m) => m.text === say), 15000);
export const told = (r: Rig, ...parts: string[]) => waitFor(() => mainReqs(r).some((b) => parts.every((p) => b.includes(p))), 15000);
