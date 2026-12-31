/* eslint-disable @typescript-eslint/no-non-null-assertion -- 断言前已用 until/length 保证存在 */
// yuan chat 端到端：真临时 core（假模型、假工人），进程内跑 runChat，管道模式逐行发。
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { spawnYuan, startYuan, type AcceptCtx, type Yuan } from '../accept/harness.ts';
import { pair } from '../src/chat/client.ts';
import { loadConfig } from '../src/config.ts';
import { fixture } from './m3-fixture.ts';
import { present, waitFor } from './helpers.ts';
import { runChat } from '../src/chat/run.ts';
import { platform } from '../src/platform/index.ts';

const cleanups: (() => unknown)[] = [];
const ctx: AcceptCtx = { defer: (fn) => { cleanups.push(fn); } };
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); });

const task = { title: '清理旧接口', goal: '把旧接口清理一下' };

async function chat(y: Yuan, input: string[], o: { pipe?: boolean; until?: (out: string[]) => boolean } = {}) {
  const out: string[] = [];
  // 交互模式下 runChat 读完输入行就返回，不等回复；这里等回复印出来再结束输入。
  const lines = (async function* () {
    for (const line of input) yield line;
    for (const t0 = Date.now(); o.until && !o.until(out) && Date.now() - t0 < 30_000;) await delay(100);
  })();
  const link = await pair(y.dir, y.port);
  const code = await runChat(link, { lines, print: (line) => { out.push(line); }, color: false, pipe: o.pipe ?? true });
  return { code, out, text: out.join('\n') };
}
function ledger<T>(y: Yuan, sql: string): T[] {
  const db = new Database(join(y.dir, 'ledger.db'), { readonly: true });
  try { return db.prepare(sql).all() as T[]; } finally { db.close(); }
}
const openCards = async (y: Yuan) => (await y.get<{ items: { id: string }[] }>('/api/inbox')).items;
const dispatchPlan = (y: Yuan) => y.fake.plan.push({ text: '我来安排。', toolCalls: [{ name: 'dispatch_task', arguments: { ...task, worker: 'claude-code', repo: y.repo } }] }, { text: '任务已派出。' });

describe('yuan chat 端到端', () => {
  it('发一句话收到回复，印收工行，返回 0', async () => {
    const y = await startYuan(ctx, { scene: 'normal' });
    y.fake.plan.push({ text: '在，说吧。' });
    const r = await chat(y, ['你在吗']);
    expect(r.out).toContain('› 你在吗');
    expect(r.out.some(l => /：在，说吧。$/.test(l))).toBe(true);
    expect(r.out.at(-1)).toMatch(/^收工 · .*出过 0 张卡/);
    expect(r.code).toBe(0);
  }, 60_000);

  it('问题卡：回答后卡关了，汇报出验收卡，y 验收，返回 0', async () => {
    const y = await startYuan(ctx, { scene: 'question:旧 API 要不要顺手删掉？' });
    dispatchPlan(y); y.fake.plan.push({ text: '做完了，等你验收。' });
    const r = await chat(y, [task.goal, '1 删掉，别留兼容层', '2 y']);
    expect(r.text).toContain('[1] 清理旧接口 · ');
    expect(r.text).toContain('旧 API 要不要顺手删掉？');
    expect(r.text).toContain('<话> 回答');
    expect(r.text).toContain('[1] 回答 · 收到');
    expect(r.text).toContain('[1] 关了');
    expect(r.text).toMatch(/\[2\] 清理旧接口 · 待你确认/);
    expect(r.text).toContain('y 验收 · q 质疑 <话>');
    expect(r.text).toContain('[2] 验收 · 收到');
    expect(await openCards(y)).toEqual([]);
    const tickets = ledger<{ title: string; accepted_at: string | null }>(y, 'SELECT title, accepted_at FROM tickets');
    expect(tickets).toHaveLength(1);
    expect(tickets[0]?.accepted_at).not.toBeNull();
    expect(r.out.at(-1)).toMatch(/^收工 · .*出过 2 张卡/);
    expect(r.code).toBe(0);
  }, 90_000);

  it.skipIf(!platform.info.can.sandbox)('审批卡拒绝：这条审批是 denied；假工人被拒后又来问，读完新卡还开着，返回 3', async () => {
    const y = await startYuan(ctx, { scene: 'ask-push' });
    dispatchPlan(y);
    const r = await chat(y, [task.goal, '1 r']);
    expect(r.text).toContain('[1] 清理旧接口 · ');
    expect(r.text).toContain('git push origin main');
    expect(r.text).toContain('a 批准 · r 拒绝');
    expect(r.text).toContain('[1] 拒绝 · 收到');
    expect(r.text).toContain('[1] 关了');
    const approvals = ledger<{ status: string }>(y, 'SELECT status FROM approvals ORDER BY rowid').map(a => a.status);
    expect(approvals[0]).toBe('denied');
    expect(approvals.at(-1)).toBe('pending');
    expect(r.out.some(l => l.startsWith('[2] 清理旧接口 · '))).toBe(true);
    expect(r.out.some(l => l.startsWith('收工 · '))).toBe(false);
    expect(r.code).toBe(3);
  }, 90_000);

  it.skipIf(!platform.info.can.sandbox)('审批卡批准：账本里是 approved', async () => {
    const y = await startYuan(ctx, { scene: 'ask-push' });
    dispatchPlan(y);
    const r = await chat(y, [task.goal, '1 a']);
    expect(r.text).toContain('a 批准 · r 拒绝');
    expect(r.text).toContain('[1] 批准 · 收到');
    expect(ledger<{ status: string }>(y, 'SELECT status FROM approvals').map(a => a.status)).toEqual(['approved']);
  }, 90_000);

  it.skipIf(!platform.info.can.sandbox)('读完时卡还开着：把卡再印一遍，返回 3', async () => {
    const y = await startYuan(ctx, { scene: 'ask-push' });
    dispatchPlan(y);
    const r = await chat(y, [task.goal]);
    expect(r.code).toBe(3);
    const heads = r.out.filter(l => l.startsWith('[1] 清理旧接口 · '));
    expect(heads.length).toBeGreaterThanOrEqual(2);
    expect(r.out.some(l => l.startsWith('收工 · '))).toBe(false);
    expect(ledger<{ status: string }>(y, 'SELECT status FROM approvals').map(a => a.status)).toEqual(['pending']);
  }, 90_000);

  it('交互模式：回复印出来后，账本里这一轮有一条 view，字数等于回复字数', async () => {
    const y = await startYuan(ctx, { scene: 'normal' });
    const reply = '好的，记下了。';
    y.fake.plan.push({ text: reply });
    const r = await chat(y, ['记一下'], { pipe: false, until: out => out.some(l => l.endsWith(`：${reply}`)) });
    expect(r.out.some(l => l.endsWith(`：${reply}`))).toBe(true);
    const views = ledger<{ units: number; ref: string }>(y, "SELECT units, ref FROM attention_events WHERE kind='view'");
    expect(views.map(v => v.units)).toEqual([[...reply].length]);
    expect(ledger<{ turn_id: string }>(y, 'SELECT turn_id FROM replies').map(x => x.turn_id)).toContain(views[0]?.ref);
  }, 60_000);

  it('管道模式：回复印出来，但账本里没有 view', async () => {
    const y = await startYuan(ctx, { scene: 'normal' });
    y.fake.plan.push({ text: '在，说吧。' });
    const r = await chat(y, ['你在吗']);
    expect(r.out.some(l => l.endsWith('：在，说吧。'))).toBe(true);
    expect(ledger(y, "SELECT 1 FROM attention_events WHERE kind='view'")).toEqual([]);
  }, 60_000);

  it.skipIf(!platform.info.can.sandbox)('管道模式、进来之前就有阻塞卡：先印元对这一句的回复，再列旧卡，返回 3', async () => {
    const y = await startYuan(ctx, { scene: 'ask-push' });
    dispatchPlan(y);
    expect((await chat(y, [task.goal])).code).toBe(3);
    y.fake.plan.push({ text: '在，说吧。', delayMs: 2000 });
    const r = await chat(y, ['你在吗']);
    const reply = r.out.findIndex(l => l.endsWith('：在，说吧。'));
    const card = r.out.findLastIndex(l => l.startsWith('[1] 清理旧接口 · '));
    expect(reply).toBeGreaterThanOrEqual(0);
    expect(card).toBeGreaterThan(reply);
    expect(r.code).toBe(3);
  }, 90_000);
});

describe('yuan chat 端到端：待验收卡与 core 掉线', () => {
  it('读完时只有待验收卡开着：不拦收工，返回 0', async () => {
    const y = await startYuan(ctx, { scene: 'normal' });
    dispatchPlan(y); y.fake.plan.push({ text: '做完了，等你验收。' });
    const r = await chat(y, [task.goal]);
    expect(r.text).toMatch(/清理旧接口 · 待你确认/);
    expect(r.out.at(-1)).toMatch(/^收工 · .*出过 1 张卡/);
    expect(r.code).toBe(0);
  }, 90_000);

  it('core 在会话中途挂了：印「断开了」，返回 1，不抛', async () => {
    const y = await spawnYuan(ctx);
    const core = await y.start();
    y.fake.plan.push({ text: '在，说吧。' });
    const out: string[] = [];
    const lines = (async function* () {
      yield '你在吗';
      for (const t0 = Date.now(); !out.some(l => l.endsWith('：在，说吧。')) && Date.now() - t0 < 30_000;) await delay(100);
      await core.kill();
      await delay(5_000);
    })();
    const link = await pair(y.dir, loadConfig(join(y.dir, 'config/yuan.yaml')).http.port);
    const code = await runChat(link, { lines, print: (line) => { out.push(line); }, color: false, pipe: false });
    expect(out.some(l => l.includes('断开了'))).toBe(true);
    expect(code).toBe(1);
  }, 60_000);
});

type Move = { text?: string; toolCalls?: { name: string; arguments: Record<string, unknown> }[] };
type Msg = { role: string; content: unknown; tool_calls?: { id: string; function: { name: string } }[]; tool_call_id?: string };
const textOf = (c: unknown): string => typeof c === 'string' ? c : Array.isArray(c) ? c.map((p: { text?: string }) => p.text ?? '').join('') : '';
/** 假模型按每次请求现算：最后是工具结果就按工具名接话，是新一轮就看这一批的话。 */
function brain(y: Yuan, think: (s: { user: string; tools: { name: string; text: string }[] }) => Move) {
  (y.fake.plan as unknown as { shift: () => unknown }).shift = () => {
    const raw = y.fake.requests.at(-1)?.body ?? '';
    if (!raw.startsWith('{')) return {};
    const msgs = (JSON.parse(raw) as { messages: Msg[] }).messages;
    let i = msgs.length; while (i > 0 && msgs[i - 1]!.role === 'tool') i--;
    const calls = new Map((msgs[i - 1]?.tool_calls ?? []).map(c => [c.id, c.function.name]));
    const tools = msgs.slice(i).map(m => ({ name: calls.get(m.tool_call_id ?? '') ?? '?', text: textOf(m.content) }));
    let j = i; while (j > 0 && msgs[j - 1]!.role === 'user') j--;
    return think({ user: tools.length ? '' : msgs.slice(j).map(m => textOf(m.content)).join('\n'), tools });
  };
}
const TWO = { title: '周报', steps: [
  { key: 's1', title: '收数据', expect: '收本周数据，交 data.md', worker: 'claude-code' },
  { key: 's2', title: '写周报', expect: '照数据写周报 weekly.md', worker: 'claude-code', after: ['s1'] },
] };
// 叫醒这一轮的话里带着清单号和步骤号。
const wakeCalls = (user: string): NonNullable<Move['toolCalls']> =>
  [...user.matchAll(/清单「[^」]*」（(plan-[^）]+)）的步骤 (\w+)「/g)].map(m => ({ name: 'judge_step', arguments: { plan_id: m[1]!, key: m[2]!, verdict: 'pass' } }));

describe('yuan chat 端到端：清单', () => {
  it('清单跑着不收工；印清单的每一次变化；做完后才收工，每一步在收工行只出现一次', async () => {
    const y = await startYuan(ctx, { scene: 'normal' });
    brain(y, ({ user, tools }) => {
      if (tools.some(t => t.name === 'plan')) return { text: '清单写好了。' };
      if (tools.some(t => t.name === 'judge_step')) return tools.some(t => t.text.includes('总汇报')) ? { text: '周报出完了。' } : { text: 'NO_REPLY' };
      const wake = wakeCalls(user);
      if (wake.length) return { text: '', toolCalls: wake };
      if (user.includes('周报')) return { text: '', toolCalls: [{ name: 'plan', arguments: TWO }] };
      return { text: 'NO_REPLY' };
    });
    const r = await chat(y, ['出本周周报：先收数据再写']);
    const at = (needle: string) => r.out.findIndex(l => l.includes(needle));
    expect(at('清单「周报」 0/2')).toBeGreaterThanOrEqual(0);
    expect(r.text).toContain('· 写周报（claude-code） — 等 收数据');
    const finished = at('清单「周报」 2/2 · 做完了');
    expect(finished).toBeGreaterThanOrEqual(0);
    // 收工只有一行，而且在清单做完之后，不是步骤之间票全停着的那一拍。
    const wraps = r.out.flatMap((l, i) => l.startsWith('收工 · ') ? [i] : []);
    expect(wraps).toHaveLength(1);
    expect(wraps[0]).toBeGreaterThan(finished);
    expect(r.out.at(-1)).toMatch(/^收工 · /);
    const wrap = r.out.at(-1)!;
    expect(wrap.split('收数据').length - 1).toBe(1);
    expect(wrap.split('写周报').length - 1).toBe(1);
    expect(r.code).toBe(0);
  }, 150_000);

  it('清单的步骤停了：印停的原因，停下的卡也带着原因，卡没处理就不收工', async () => {
    const y = await startYuan(ctx, { scene: 'normal' });
    const one = { title: '长活', steps: [{ key: 'only', title: '慢慢做', expect: '交 out.md', worker: 'claude-code' }] };
    brain(y, ({ user, tools }) => {
      if (tools.some(t => t.name === 'plan')) return { text: '好。' };
      if (tools.some(t => t.name === 'judge_step')) return { text: '这一步做不成，清单停了。' };
      const wake = wakeCalls(user).map(c => ({ ...c, arguments: { ...c.arguments, verdict: 'stop', note: '交出来的不是要的文件' } }));
      if (wake.length) return { text: '', toolCalls: wake };
      if (user.includes('长活')) return { text: '', toolCalls: [{ name: 'plan', arguments: one }] };
      return { text: 'NO_REPLY' };
    });
    const r = await chat(y, ['做个长活']);
    expect(r.text).toContain('✗ 慢慢做（claude-code） — 交出来的不是要的文件');
    expect(r.text).toContain('0/1 · 停了');
    expect(r.text).toContain('[1] 慢慢做 · 清单已停在这一步：交出来的不是要的文件');
    expect(r.out.some(l => l.startsWith('收工 · '))).toBe(false);
    expect(r.code).toBe(3);
  }, 150_000);

  it('旧 core 的 /api/tasks 没有 plans 字段：照常派活、照常收工', async () => {
    const y = await startYuan(ctx, { scene: 'normal' });
    dispatchPlan(y); y.fake.plan.push({ text: '做完了，等你验收。' });
    const real = globalThis.fetch;
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const res = await real(input, init);
      if (!String(input).endsWith('/api/tasks')) return res;
      const old = await res.json() as { plans?: unknown }; delete old.plans;
      return new Response(JSON.stringify(old), { status: res.status, headers: res.headers });
    });
    cleanups.push(() => spy.mockRestore());
    const r = await chat(y, [task.goal]);
    expect(r.text).toMatch(/清理旧接口 · 待你确认/);
    expect(r.out.at(-1)).toMatch(/^收工 · .*出过 1 张卡/);
    expect(r.code).toBe(0);
  }, 90_000);
});

describe('yuan chat 收工', () => {
  // 只替掉看板接口：要的是「票做完了、只见过停在核实时那条汇报」这一拍。
  it('停在核实时的那条汇报不算报完：票做完后等到做完的汇报才收工', async () => {
    const f = fixture();
    f.ledger.db.prepare("UPDATE tickets SET status='running' WHERE id=?").run(f.ticket.id);
    const running = present(f.tickets.view(f.ticket.id));
    f.tickets.setState(f.ticket.id, 'ended', 'done');
    const ended = present(f.tickets.view(f.ticket.id));
    const report = (state: 'doubt' | 'awaiting') => ({ type: 'assistant_message', event_id: state, report_tickets: [{ id: f.ticket.id, title: 'task', state }] });
    const messages = [report('doubt')];
    let polls = 0; let current = running; let events!: ReadableStreamDefaultController<Uint8Array>;
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const { pathname } = new URL(input as string);
      if (pathname === '/api/stream') return new Response(new ReadableStream<Uint8Array>({ start: (c) => { events = c; init?.signal?.addEventListener('abort', () => c.close()); } }));
      if (pathname === '/api/meta') return json({ name: '元' });
      if (pathname === '/api/brain') return json({ brains: [] });
      if (pathname === '/api/inbox') return json({ items: [] });
      if (pathname === '/api/tasks') return json({ tasks: [current], plans: [] });
      if (pathname === '/api/agent/status') return json({ state: 'idle', turn_id: null });
      if (init?.method === 'POST') { current = ended; events.enqueue(new TextEncoder().encode(`event: task.updated\ndata: ${JSON.stringify(ended)}\n\n`)); return json({}, 202); }
      polls++;
      return json({ messages, pending: [] });
    });
    cleanups.push(() => spy.mockRestore());
    const out: string[] = [];
    const done = runChat({ base: 'http://chat.invalid', cookie: '' }, { lines: (async function* () { yield '做好了吗'; })(), print: (line) => { out.push(line); }, color: false, pipe: true });
    await waitFor(() => polls >= 4);
    expect(out.some((l) => l.startsWith('收工'))).toBe(false);
    messages.push(report('awaiting'));
    expect(await done).toBe(0);
    expect(out.at(-1)).toMatch(/^收工 · /);
  });
});
