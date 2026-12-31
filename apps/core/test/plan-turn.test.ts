/* eslint-disable @typescript-eslint/no-non-null-assertion -- 断言前已用 until/length 保证存在 */
type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
import { createRequire } from 'node:module';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';
import type { PlanView, TasksResponse } from '@yuan/shared';
import { startYuan, until, type AcceptCtx, type Yuan } from '../accept/harness.ts';

// 重启后 core 一起来就会补叫醒，模型得在 core 起来之前就接好。
const early = vi.hoisted(() => ({ hook: undefined as undefined | ((f: { plan: unknown[]; requests: { body: string }[] }) => void) }));
vi.mock('./fakes/fake-llm.ts', async (orig) => {
  const m = await orig<typeof import('./fakes/fake-llm.ts')>();
  return { ...m, startFakeLLM: async () => { const f = await m.startFakeLLM(); early.hook?.(f as never); return f; } };
});

// 真临时 core + 假模型 + 假工人：看清单从主人一句话到做完、叫醒那一轮的权限、崩溃重启。
const Database = createRequire(import.meta.url)('better-sqlite3') as typeof import('better-sqlite3');
const cleanups: (() => unknown)[] = [];
const ctx: AcceptCtx = { defer: (fn) => { cleanups.push(fn); } };
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); });

type Msg = { role: string; content: unknown; tool_calls?: { id: string; function: { name: string } }[]; tool_call_id?: string };
type Move = { text?: string; toolCalls?: { name: string; arguments: Record<string, unknown> }[] };
type Seen = { user: string; tools: { name: string; text: string }[]; body: { messages: Msg[]; tools?: { function?: { name: string } }[] } };
const textOf = (c: unknown): string => typeof c === 'string' ? c : Array.isArray(c) ? c.map((p: { text?: string }) => p.text ?? '').join('') : '';
const q = (y: { dir: string }, sql: string, ...args: unknown[]) => {
  const db = new Database(join(y.dir, 'ledger.db'), { readonly: true });
  try { return db.prepare(sql).all(...args) as Row[]; } finally { db.close(); }
};
/** 假模型按每次请求现算：最后是工具结果就按工具名接话，是新一轮就看这一批的话。 */
function install(y: { fake: { plan: unknown[]; requests: { body: string }[] } }, brain: (s: Seen) => Move) { script(y.fake, brain); }
function script(fake: { plan: unknown[]; requests: { body: string }[] }, brain: (s: Seen) => Move) {
  (fake.plan as unknown as { shift: () => unknown }).shift = () => {
    const raw = fake.requests.at(-1)?.body ?? '';
    if (!raw.startsWith('{')) return {};
    const body = JSON.parse(raw) as Seen['body']; const msgs = body.messages;
    let i = msgs.length; while (i > 0 && msgs[i - 1]!.role === 'tool') i--;
    const calls = new Map((msgs[i - 1]?.tool_calls ?? []).map((c) => [c.id, c.function.name]));
    const tools = msgs.slice(i).map((m) => ({ name: calls.get(m.tool_call_id ?? '') ?? '?', text: textOf(m.content) }));
    let j = i; while (j > 0 && msgs[j - 1]!.role === 'user') j--;
    return brain({ user: tools.length ? '' : msgs.slice(j).map((m) => textOf(m.content)).join('\n'), tools, body });
  };
}
// 不回话的叫醒轮不留助手消息，前几次叫醒会堆在后面的请求里：只认现在还在等判的步骤。
const woken = (y: { dir: string }, user: string) => {
  const judging = new Set(q(y, "SELECT plan_id||' '||key AS k FROM plan_steps WHERE status='judging'").map((r) => r.k));
  return [...new Map([...user.matchAll(/清单「[^」]*」（(plan-[^）]+)）的步骤 (\w+)「/g)].map((m) => [`${m[1]} ${m[2]}`, { plan_id: m[1]!, key: m[2]! }])).entries()]
    .filter(([k]) => judging.has(k)).map(([, w]) => w);
};
const said = async (y: Yuan) => (await y.get<{ messages: { type: string; text: string; report_tickets?: { id: string }[] }[] }>('/api/messages?limit=80')).messages.filter((m) => m.type === 'assistant_message');
const stepRows = (y: Yuan) => q(y, 'SELECT key,status,ticket_id FROM plan_steps ORDER BY position');
const stepStatus = (y: Yuan) => stepRows(y).map((s) => `${s.key}=${s.status}`).join(' ');
const planId = (y: Yuan) => q(y, 'SELECT id FROM plans')[0]!.id as string;

const THREE = { title: 'ADHD 体验站', steps: [
  { key: 'research_a', title: '调研甲', expect: '调研 ADHD 自评工具，交一份 a.md', worker: 'claude-code' },
  { key: 'research_b', title: '调研乙', expect: '调研 ADHD 体验类网站，交一份 b.md', worker: 'claude-code' },
  { key: 'synth', title: '对比综合', expect: '对比两份调研，交综合报告 report.md', worker: 'claude-code', after: ['research_a', 'research_b'] },
] };

it('主人一句话建清单，叫醒轮判过且不出声，终点交付后只挂终点票，收下一起收', async () => {
  const y = await startYuan(ctx, { scene: 'normal' });
  const blocked: string[] = [];
  let first = true;
  install(y, ({ user, tools, body }) => {
    for (const m of body.messages) if (m.role === 'tool') blocked.push(textOf(m.content));
    if (tools.some((t) => t.name === 'plan')) return { text: '清单写好了：两路调研同时做，都过了再综合。' };
    if (tools.some((t) => t.name === 'judge_step')) return tools.some((t) => t.text.includes('总汇报')) ? { text: '都做完了：两份调研和综合报告都在任务目录里。' } : { text: 'NO_REPLY' };
    if (tools.some((t) => t.name === 'accept_task')) return { text: '收下了。' };
    const wake = woken(y, user);
    if (wake.length) {
      const calls: NonNullable<Move['toolCalls']> = wake.map((w) => ({ name: 'judge_step', arguments: { ...w, verdict: 'pass' } }));
      // 叫醒轮里这些动手的工具一律不放行；判这一步照常。
      if (first) { first = false; calls.push({ name: 'dispatch_task', arguments: { title: 'x', goal: 'x' } }, { name: 'bash', arguments: { command: 'ls' } }, { name: 'accept_task', arguments: { asked: 'x' } }, { name: 'steer_task', arguments: { ticket_id: 'x', text: 'x' } }, { name: 'cancel_task', arguments: { ticket_id: 'x' } }, { name: 'cancel_plan', arguments: { plan_id: 'x', asked: 'x' } }, { name: 'remember', arguments: { text: 'x' } }); }
      return { text: '', toolCalls: calls };
    }
    if (tools.some((t) => t.name === 'judge_step')) return { text: 'NO_REPLY' };
    if (user.includes('甲没问题')) return { text: '', toolCalls: [{ name: 'judge_step', arguments: { plan_id: planId(y), key: 'research_a', verdict: 'pass' } }] };
    if (user.includes('帮我做个 ADHD')) return { text: '', toolCalls: [{ name: 'plan', arguments: THREE }] };
    if (user.includes('收下')) return { text: '', toolCalls: [{ name: 'accept_task', arguments: { asked: '收下' } }] };
    return { text: 'NO_REPLY' };
  });
  await y.say('帮我做个 ADHD 体验站：两路调研同时做，再对比综合');
  await until('清单做完', () => q(y, "SELECT 1 FROM plans WHERE status='done'")[0], 90_000);
  await until('总汇报说出口', async () => (await said(y)).length >= 2 || undefined, 30_000);

  const msgs = await said(y);
  expect(msgs.map((m) => m.text)).toEqual(['清单写好了：两路调研同时做，都过了再综合。', '都做完了：两份调研和综合报告都在任务目录里。']);
  const synth = stepRows(y).find((s) => s.key === 'synth')!.ticket_id as string;
  expect((msgs[1]!.report_tickets ?? []).map((t) => t.id)).toEqual([synth]);
  expect(q(y, "SELECT COUNT(*) n FROM turns WHERE source='plan'")[0]!.n).toBeGreaterThanOrEqual(3);
  // dispatch_task、bash、accept_task、steer_task、cancel_task、cancel_plan、remember 七个都被拦
  const wakeBlock = '这一轮是清单叫醒：只能查、判这一步、改清单。';
  expect(blocked.filter((t) => t === wakeBlock).length).toBeGreaterThanOrEqual(6);
  expect(blocked).toContain('只有主人发话的这一轮能取消清单。');
  expect(blocked.some((t) => t.includes('Validation failed'))).toBe(false);
  expect(q(y, 'SELECT COUNT(*) n FROM tickets')[0]!.n).toBe(3);

  const tasks = await y.get<TasksResponse>('/api/tasks');
  expect(tasks.plans.map((p) => p.status)).toEqual(['done']);
  expect(q(y, 'SELECT COUNT(*) n FROM tickets WHERE accepted_at IS NOT NULL')[0]!.n).toBe(0);
  await y.say('收下');
  await until('全部收下', () => q(y, 'SELECT COUNT(*) n FROM tickets WHERE accepted_at IS NOT NULL')[0]!.n === 3 || undefined, 30_000);
}, 150_000);

it('叫醒轮能查、能加一步（写 reason）、判这一步；新加的步骤会按时开工', async () => {
  const y = await startYuan(ctx, { scene: 'normal' });
  const two = { title: '周报', steps: [
    { key: 's1', title: '收数据', expect: '收本周数据，交 data.md', worker: 'claude-code' },
    { key: 's2', title: '写周报', expect: '照数据写周报 weekly.md', worker: 'claude-code', after: ['s1'] },
  ] };
  const added = { title: '周报', steps: [two.steps[0]!, { key: 's1b', title: '核数据', expect: '核一遍数据，交 check.md', worker: 'claude-code', after: ['s1'] }, { ...two.steps[1]!, after: ['s1', 's1b'] }] };
  let listed = ''; let extended = false;
  install(y, ({ user, tools }) => {
    if (tools.some((t) => t.name === 'plan' && t.text.includes('"rev":1'))) return { text: '好。' };
    if (tools.some((t) => t.name === 'judge_step')) return { text: 'NO_REPLY' };
    if (tools.some((t) => t.name === 'plan')) {
      extended = true; listed = tools.find((t) => t.name === 'list_tasks')?.text ?? '';
      return { text: '', toolCalls: [{ name: 'judge_step', arguments: { plan_id: planId(y), key: 's1', verdict: 'pass' } }] };
    }
    const wake = woken(y, user);
    if (wake.length) {
      if (wake[0]!.key === 's1' && !extended) return { text: '', toolCalls: [{ name: 'list_tasks', arguments: {} }, { name: 'plan', arguments: { plan_id: wake[0]!.plan_id, ...added, reason: '数据要先核一遍' } }] };
      return { text: '', toolCalls: wake.map((w) => ({ name: 'judge_step', arguments: { ...w, verdict: 'pass' } })) };
    }
    if (user.includes('周报')) return { text: '', toolCalls: [{ name: 'plan', arguments: two }] };
    return { text: 'NO_REPLY' };
  });
  await y.say('出本周周报：先收数据再写');
  await until('三步都过', () => stepStatus(y) === 's1=passed s1b=passed s2=passed' || undefined, 120_000);
  expect(listed).toContain('收数据');
  expect(q(y, "SELECT status FROM plans")[0]!.status).toBe('done');
}, 150_000);

const wakes = (y: { dir: string }) => q(y, "SELECT s.key,i.body FROM inbound i JOIN plan_steps s ON s.ticket_id=i.ticket_id WHERE i.source='plan' ORDER BY i.rowid") as { key: string; body: string }[];
const cards = (y: { dir: string }) => q(y, "SELECT kind,body,status FROM inbox_items WHERE id LIKE '%:unjudged:%' ORDER BY rowid").map((c) => ({ kind: c.kind as string, status: c.status as string, ...JSON.parse(c.body as string) as { type: string; key: string } }));
const TWO = { title: '两步', steps: [{ key: 's1', title: '第一步', expect: '交 one.md', worker: 'claude-code' }, { key: 's2', title: '第二步', expect: '交 two.md', worker: 'claude-code', after: ['s1'] }] };

it('叫醒轮没判：自动补叫一次；补叫时判过，清单自己走完，主人不用再说话', async () => {
  const y = await startYuan(ctx, { scene: 'normal' });
  let dodged = false;
  install(y, ({ user, tools }) => {
    if (tools.some((t) => t.name === 'plan')) return { text: '好。' };
    if (tools.some((t) => t.name === 'judge_step')) return tools.some((t) => t.text.includes('总汇报')) ? { text: '两步都做完了。' } : { text: 'NO_REPLY' };
    const wake = woken(y, user);
    if (wake.length) {
      if (!dodged) { dodged = true; return { text: 'NO_REPLY' }; }
      return { text: '', toolCalls: wake.map((w) => ({ name: 'judge_step', arguments: { ...w, verdict: 'pass' } })) };
    }
    if (user.includes('两步')) return { text: '', toolCalls: [{ name: 'plan', arguments: TWO }] };
    return { text: 'NO_REPLY' };
  });
  await y.say('做个两步的活');
  await until('清单做完', () => q(y, "SELECT 1 FROM plans WHERE status='done'")[0], 120_000);
  await until('总汇报说出口', async () => (await said(y)).length >= 2 || undefined, 30_000);
  expect(wakes(y).map((w) => w.key)).toEqual(['s1', 's1', 's2']);
  expect(wakes(y)[0]!.body).not.toMatch(/上次.*这一步没判/);
  expect(wakes(y)[1]!.body).toMatch(/上次.*这一步没判/);
  expect(cards(y)).toEqual([]);
  expect(q(y, "SELECT COUNT(*) n FROM inbound WHERE source='chat'")[0]!.n).toBe(1);
  expect((await said(y)).map((m) => m.text)).toEqual(['好。', '两步都做完了。']);
}, 150_000);

it('叫醒轮只回 NO_REPLY：补叫一次仍不判就出卡，主人下一句的那一轮权限全开，能判、卡收掉；叫醒轮中途崩了，重启后同一步只再叫醒一次', async () => {
  const saved = mkdtempSync(join(tmpdir(), 'yuan-plan-saved-'));
  let wakeTurn = '';
  {
    const y = await startYuan(ctx, { scene: 'normal' });
    let ownerTools: string[] = [];
    let hung = false;
    install(y, ({ user, tools, body }) => {
      if (tools.some((t) => t.name === 'plan')) return { text: '好。' };
      if (tools.some((t) => t.name === 'judge_step')) return { text: '第一步过了，第二步开工。' };
      if (user.includes('看过了')) {
        ownerTools = (body.tools ?? []).map((t) => t.function?.name ?? '');
        return { text: '', toolCalls: [{ name: 'judge_step', arguments: { plan_id: planId(y), key: 's1', verdict: 'pass' } }] };
      }
      const wake = woken(y, user);
      // 第二步的叫醒轮一直不回话：留到关 core 时当作跑到一半。
      if (wake.some((w) => w.key === 's2')) { hung = true; return { hang: true } as Move; }
      if (wake.length) return { text: 'NO_REPLY' };
      if (user.includes('两步')) return { text: '', toolCalls: [{ name: 'plan', arguments: TWO }] };
      return { text: 'NO_REPLY' };
    });
    await y.say('做个两步的活');
    await until('出卡', () => cards(y)[0], 120_000);
    await delay(2500);
    expect(stepStatus(y)).toBe('s1=judging s2=pending');
    expect(q(y, 'SELECT status FROM plans')[0]!.status).toBe('active');
    expect(wakes(y).map((w) => w.key)).toEqual(['s1', 's1']);
    expect(cards(y)).toEqual([expect.objectContaining({ kind: 'alert', type: 'plan_unjudged', key: 's1', status: 'open' })]);
    expect((await said(y)).map((m) => m.text)).toEqual(['好。']);
    await y.say('第一步我看过了');
    await until('s2 叫醒轮开跑', () => hung || undefined, 120_000);
    wakeTurn = q(y, "SELECT id FROM turns WHERE source='plan' AND status='running'")[0]!.id as string;
    expect(stepStatus(y)).toBe('s1=passed s2=judging');
    await until('卡收掉', () => cards(y)[0]?.status === 'resolved' || undefined, 30_000);
    expect(cards(y)).toHaveLength(1);
    expect(ownerTools).toEqual(expect.arrayContaining(['dispatch_task', 'bash', 'accept_task', 'cancel_plan', 'judge_step', 'plan']));
    await cleanups.pop()!(); // 先关 core，账本落盘后再拷
    cpSync(y.dir, saved, { recursive: true });
    for (const fn of cleanups.splice(0).reverse()) await fn();
    ctx.defer(() => rmSync(saved, { recursive: true, force: true }));
  }
  const seen: string[] = [];
  const at = { dir: '' };
  early.hook = (f) => script(f as never, ({ user }) => {
    const wake = woken(at, user);
    if (wake.length) { seen.push(...wake.map((w) => w.key)); return { text: '', toolCalls: wake.map((w) => ({ name: 'judge_step', arguments: { ...w, verdict: 'pass' } })) }; }
    return { text: 'NO_REPLY' };
  });
  ctx.defer(() => { early.hook = undefined; });
  const y = await startYuan(ctx, { scene: 'normal', prepare: (dir) => {
    at.dir = dir;
    cpSync(saved, dir, { recursive: true, force: true, filter: (src) => !/[\\/](config|repo)([\\/]|$)/.test(src.slice(saved.length)) });
    const db = new Database(join(dir, 'ledger.db'));
    // 叫醒轮跑到一半 core 崩了：轮还在 running，叫醒 inbound 已经 processed=1。
    db.prepare("UPDATE turns SET status='running',ended_at=NULL WHERE id=?").run(wakeTurn);
    db.prepare("UPDATE inbound SET processed=1,turn_id=? WHERE source='plan' AND ticket_id=(SELECT ticket_id FROM plan_steps WHERE key='s2')").run(wakeTurn);
    db.close();
  } });
  await until('清单做完', () => q(y, "SELECT 1 FROM plans WHERE status='done'")[0], 60_000);
  await delay(2500);
  expect(seen).toEqual(['s2']);
  expect(stepStatus(y)).toBe('s1=passed s2=passed');
  expect(wakes(y).map((w) => w.key)).toEqual(['s1', 's1', 's2']);
  expect(cards(y).map((c) => c.status)).toEqual(['resolved']);
}, 150_000);

it('取消整张清单要主人原话：对不上被拒，对得上才停；看板确认也能停', async () => {
  const y = await startYuan(ctx, { scene: 'normal' });
  const results: string[] = [];
  const one = { title: '长活', steps: [{ key: 'only', title: '慢慢做', expect: '交 out.md', worker: 'claude-code' }] };
  install(y, ({ user, tools }) => {
    for (const t of tools) if (t.name === 'cancel_plan') results.push(t.text);
    if (tools.some((t) => t.name === 'plan')) return { text: '好。' };
    if (tools.some((t) => t.name === 'cancel_plan')) return { text: 'NO_REPLY' };
    if (user.includes('这活不做了')) return { text: '', toolCalls: [{ name: 'cancel_plan', arguments: { plan_id: planId(y), asked: '主人从没说过的话' } }, { name: 'cancel_plan', arguments: { plan_id: planId(y), asked: '这活不做了' } }] };
    if (user.includes('长活')) return { text: '', toolCalls: [{ name: 'plan', arguments: one }] };
    return { text: 'NO_REPLY' };
  });
  await y.say('做个长活');
  await until('清单建好', () => q(y, 'SELECT 1 FROM plans')[0], 30_000);
  await y.say('这活不做了');
  await until('清单停下', () => q(y, "SELECT 1 FROM plans WHERE status='stopped'")[0], 30_000);
  // 停下先落库，第二次取消的结果要到模型下一次请求才拿得到。
  await until('两次取消的结果都回到模型', () => results.length >= 2, 30_000);
  expect(results[0]).toContain('asked_not_found');
  expect(results[1]).toContain('"ok":true');
  expect(q(y, 'SELECT stop_reason FROM plans')[0]!.stop_reason).toBe('cancelled');
}, 150_000);

it('看板取消整张清单：领确认令牌再确认，清单停下', async () => {
  const y = await startYuan(ctx, { scene: 'normal' });
  install(y, ({ user, tools }) => {
    if (tools.some((t) => t.name === 'plan')) return { text: '好。' };
    if (user.includes('长活')) return { text: '', toolCalls: [{ name: 'plan', arguments: { title: '长活', steps: [{ key: 'only', title: '慢慢做', expect: '交 out.md', worker: 'claude-code' }] } }] };
    return { text: 'NO_REPLY' };
  });
  await y.say('做个长活');
  const id = await until('清单建好', () => q(y, 'SELECT id FROM plans')[0]?.id as string | undefined, 30_000);
  const json = { 'content-type': 'application/json' };
  const nonce = await (await y.client(`/api/privileged/plans/${id}/nonce`, { method: 'POST', headers: json, body: '{}' })).json() as { nonce: string };
  const res = await y.client(`/api/privileged/plans/${id}/cancel`, { method: 'POST', headers: json, body: JSON.stringify({ nonce: nonce.nonce, confirm_method: 'session_nonce' }) });
  expect(res.status).toBe(200);
  const plans = (await y.get<TasksResponse>('/api/tasks')).plans;
  expect(plans.map((p: PlanView) => p.status)).toEqual(['stopped']);
}, 150_000);

it('每一轮的上下文都带清单：一步一行，状态随进度变', async () => {
  const y = await startYuan(ctx, { scene: 'normal' });
  const lines: string[] = [];
  install(y, ({ user, tools, body }) => {
    const all = JSON.stringify(body.messages);
    const m = all.match(/- research_a「调研甲」：[^\\]*/); if (m) lines.push(m[0]);
    if (tools.some((t) => t.name === 'plan')) return { text: '好。' };
    if (tools.some((t) => t.name === 'judge_step')) return { text: 'NO_REPLY' };
    if (user.includes('甲没问题')) return { text: '', toolCalls: [{ name: 'judge_step', arguments: { plan_id: planId(y), key: 'research_a', verdict: 'pass' } }] };
    if (user.includes('ADHD')) return { text: '', toolCalls: [{ name: 'plan', arguments: THREE }] };
    return { text: 'NO_REPLY' };
  });
  await y.say('做个 ADHD 体验站');
  await until('甲做完', () => stepStatus(y).startsWith('research_a=judging') || undefined, 60_000);
  await y.say('进展如何');
  await until('带到等元判', () => lines.some((l) => l.includes('等元判')) || undefined, 30_000);
  expect(lines.at(-1)).toContain('等元判');
  const synthLine = JSON.stringify(y.fake.requests.at(-1)?.body ?? '');
  expect(synthLine).toContain('等开工');
  expect(synthLine).toContain('等 research_a、research_b');
  expect(synthLine).toContain('（终点）');
  await y.say('甲没问题，过');
  await until('甲判过', () => stepStatus(y).startsWith('research_a=passed') || undefined, 30_000);
  await y.say('再看看进展');
  await until('带到过了', () => lines.some((l) => l.includes('：过了')) || undefined, 30_000);
}, 150_000);

it('上一步是工人：下一步工人拿到的话里有它的要求和交来的话（含没做的），背景再长也不截', async () => {
  const said = '甲做完了。没做：第二个网站打不开';
  const y = await startYuan(ctx, { scene: `message:${said}` });
  install(y, ({ user, tools }) => {
    if (tools.length) return { text: '好' };
    const wake = woken(y, user).filter((w) => w.key === 'a');
    if (wake.length) return { text: '', toolCalls: wake.map((w) => ({ name: 'judge_step', arguments: { ...w, verdict: 'pass' } })) };
    if (user.includes('做两步')) return { text: '', toolCalls: [{ name: 'plan', arguments: { title: '两步', steps: [
      { key: 'a', title: '查网站', expect: '查两个网站', worker: 'claude-code' },
      { key: 'b', title: '写结论', expect: '一份结论', worker: 'claude-code', context: '长'.repeat(8000), after: ['a'] },
    ] } }] };
    return { text: 'NO_REPLY' };
  });
  await y.say('做两步：先查再写');
  const sent = () => readFileSync(y.workerLog, 'utf8').split('\n').find((l) => l.includes('session/prompt') && l.includes('任务目标') && l.includes('kind=\\"upstream\\"'));
  await until('第二步开工', () => existsSync(y.workerLog) ? sent() : undefined, 90_000);
  const prompt = sent() ?? '';
  const section = /kind=\\"upstream\\">(.*?)<\/yuan_data>/.exec(prompt)?.[1] ?? '';
  for (const s of ['【查网站】', '它当时要做的：查两个网站', said]) expect(section).toContain(s);
}, 150_000);

it.each([['「先做」那一轮', true], ['他让做的那一轮', false]])('两步清单写在%s：只有先做的那张，最后一步叫醒元时才带来历说明', async (_when, pulsed) => {
  const y = await startYuan(ctx, { scene: 'normal' });
  let picked = false;
  const two = { text: '', toolCalls: [{ name: 'plan', arguments: { title: '周报', steps: [
    { key: 'a', title: '汇总数据', expect: '一份数据', worker: 'claude-code' },
    { key: 'b', title: '写草稿', expect: '一份草稿', worker: 'claude-code', after: ['a'] },
  ] } }] };
  install(y, ({ user, tools }) => {
    if (tools.length) return { text: 'NO_REPLY' };
    // 那一拍的判断：挑主人说过要做的那句。
    const from = /\[([^\]\s]+)\][^\n]*周报弄一下/.exec(user)?.[1];
    if (user.includes('owner_said') && from) {
      if (picked) return { text: '{"do":null,"watch":[]}' };
      picked = true;
      return { text: JSON.stringify({ do: { title: '起草周报', from, todo: '汇总数据再写草稿' }, watch: [] }) };
    }
    const wake = woken(y, user);
    if (wake.length) return { text: '', toolCalls: wake.map((w) => ({ name: 'judge_step', arguments: { ...w, verdict: 'pass' } })) };
    if (user.includes('先做。下面这件事') || user.includes('分两步做')) return two;
    return { text: 'NO_REPLY' };
  });
  const wakes = () => q(y, "SELECT body FROM inbound WHERE source='plan' ORDER BY rowid").map((r) => r.body as string);
  if (pulsed) {
    await y.say('周报弄一下');
    await until('那句话处理完', () => q(y, "SELECT 1 FROM inbound WHERE source='chat' AND processed=1")[0]);
    expect((await y.post('/api/pulse/run', {})).status).toBe(200);
  } else await y.say('周报分两步做');
  await until('两步都叫醒过元', () => wakes().length >= 2 || undefined, 90_000);
  const [first, last] = wakes();
  expect(first).toContain('步骤 a「汇总数据」');
  expect(first).not.toContain('自己先做的');
  expect(last).toContain('步骤 b「写草稿」');
  if (pulsed) expect(last).toContain('自己先做的');
  else expect(last).not.toContain('自己先做的');
}, 150_000);
