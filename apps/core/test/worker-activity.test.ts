import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import { activityText } from '@yuan/shared';
import { Ledger } from '../src/ledger/db.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { codexRetry, watchAntigravity } from '../src/workers/upstream.ts';
import { present } from './helpers.ts';

const closers: (() => void)[] = [];
afterEach(() => { vi.useRealTimers(); for (const close of closers.splice(0).reverse()) close(); });

const MIN = 60_000;
function running() {
  const d = mkdtempSync(join(tmpdir(), 'yuan-activity-'));
  const ledger = new Ledger(d); closers.push(() => ledger.close());
  const tickets = new Tickets(ledger);
  const ticket = tickets.dispatch('activity-test', { title: '检查项目', goal: '检查', repo: d, worker: 'fake', threadId: 'thr-main', nodeId: 'mac', completion: [] });
  const a = present(tickets.latest(ticket.id));
  const base = Date.parse('2026-12-17T00:00:00.000Z');
  const iso = (min: number) => new Date(base + min * MIN).toISOString();
  ledger.db.prepare("UPDATE assignments SET status='running',started_at=? WHERE id=?").run(iso(0), a.id);
  const event = (min: number, kind: string, payload: unknown = {}) => ledger.db.prepare('INSERT INTO worker_events(assignment_id,kind,payload,at) VALUES(?,?,?,?)').run(a.id, kind, JSON.stringify(payload), iso(min));
  const view = () => present(tickets.view(ticket.id));
  const says = (min: number) => activityText(present(view().activity), base + min * MIN);
  return { ledger, ticket, a, event, view, says, iso };
}

it('命令跑多久都算在干活，说已经跑了几分', () => {
  const f = running();
  f.event(1, 'tool_call', { toolCallId: 't1', title: 'pnpm test', status: 'pending' });
  expect(f.says(1)).toEqual({ text: 'pnpm test', stuck: false });
  expect(f.says(41)).toEqual({ text: '已运行 40 分钟 · pnpm test', stuck: false });
  f.event(41, 'tool_result', { toolCallId: 't1', status: 'completed' });
  expect(f.says(41)).toEqual({ text: null, stuck: false });
});

it('一条命令刷了几百行输出，也从它开始那一刻算', () => {
  const f = running();
  f.event(0, 'tool_call', { toolCallId: 't1', title: 'pnpm build', status: 'pending' });
  for (let n = 0; n < 300; n++) f.event(20, 'tool_result', { toolCallId: 't1', status: 'in_progress' });
  expect(f.says(30)).toEqual({ text: '已运行 30 分钟 · pnpm build', stuck: false });
});

it('没在跑命令：等模型几分钟是正常的，满 5 分钟标成没动静，一有动静就恢复', () => {
  const f = running();
  f.event(1, 'message_chunk', { content: { text: '我先看看' } });
  expect(f.says(1)).toEqual({ text: '撰写中', stuck: false });
  expect(f.says(5)).toEqual({ text: '等待模型 4 分钟', stuck: false });
  expect(f.says(6)).toEqual({ text: '5 分钟无响应', stuck: true });
  f.event(7, 'thought');
  expect(f.says(7)).toEqual({ text: '思考中', stuck: false });
});

it('上游报错在重试：说报了什么、第几次；重试不算动静，接上了就消失', () => {
  const f = running();
  f.event(1, 'tool_call', { toolCallId: 't1', title: 'ls -la', status: 'completed' });
  f.event(3, 'upstream_retry', { text: '上游报错 502' });
  f.event(6, 'upstream_retry', { text: '上游报错 502' });
  expect(f.says(6)).toEqual({ text: '上游报错 502，第 2 次重试', stuck: true });
  expect(f.view().activity?.last_active_at).toBe(f.iso(1));
  f.event(8, 'message_chunk', { content: { text: '好了' } });
  expect(f.says(8)).toEqual({ text: '撰写中', stuck: false });
});

it('元在核实时工人本来就不出声，不算卡', () => {
  const f = running();
  f.event(1, 'message_chunk', { content: { text: '做完了' } });
  f.event(2, 'verifying');
  expect(f.says(17)).toEqual({ text: '核实中，已 15 分钟', stuck: false });
});

it('断开重连后排队的那一小段，说在重连；没断过的排队不说', () => {
  const f = running();
  f.ledger.db.prepare("UPDATE assignments SET status='queued' WHERE id=?").run(f.a.id);
  expect(f.view().activity).toBeUndefined();
  f.ledger.db.prepare("UPDATE assignments SET status='failed' WHERE id=?").run(f.a.id);
  f.event(12, 'stalled');
  f.ledger.db.prepare("INSERT INTO assignments(id,ticket_id,session_id,worker,node_id,status) SELECT 'asg-next',ticket_id,session_id,worker,node_id,'queued' FROM assignments WHERE id=?").run(f.a.id);
  expect(f.says(12)).toEqual({ text: '连接中断，正在重连', stuck: true });
});

it('用时从第一次开工算，不是从最近几步算', () => {
  const f = running();
  for (let n = 100; n < 110; n++) f.event(n, 'tool_call', { toolCallId: `t${n}`, title: 'ls' });
  expect(f.view().started_at).toBe(f.iso(0));
});

it('Codex 的重试从它的会话更新里认出来，别的会话更新不算', () => {
  const error = { message: 'Reconnecting... 2/5', codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } }, willRetry: true };
  expect(codexRetry({ sessionUpdate: 'session_info_update', _meta: { codex: { error } } })).toEqual({ text: '和上游断了', status: null });
  expect(codexRetry({ _meta: { codex: { error: { ...error, codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 503 } } } } } })).toEqual({ text: '上游报错 503', status: 503 });
  expect(codexRetry({ _meta: { codex: { error: { ...error, willRetry: false } } } })).toBeNull();
  expect(codexRetry({ _meta: { codex: { threadStatus: { type: 'active' } } } })).toBeNull();
});

// 文字抄自 1.6.2 真断线的会话库：掐连接、中转回 503 和 502。
const agy = {
  cut: 'API error (attempt 1): request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": unexpected EOF',
  s503: 'API error (attempt 2): transport error (Unavailable, HTTP 503): The model is overloaded. Please try again later.: UNAVAILABLE (code 503): The model is overloaded. Please try again later.',
  s502: 'API error (attempt 3): request failed (code 502): HTML response "502 Bad Gateway"',
  gaveUp: 'There was a network issue connecting to the server, please try again.\u0012agent executor error: generating and executing: request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": unexpected EOF',
  gaveUp503: 'Agent execution terminated due to error.\u0012HUNAVAILABLE (code 503): The model is overloaded. Please try again later.\u001aHTTP 503 Service Unavailable',
};
function agySession() {
  vi.useFakeTimers();
  const home = mkdtempSync(join(tmpdir(), 'yuan-agy-')); const dir = join(home, '.gemini/antigravity-cli/conversations'); mkdirSync(dir, { recursive: true });
  const db = new Database(join(dir, 's1.db')); closers.push(() => db.close());
  db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)');
  const step = (idx: number, type: number, text: string) => db.prepare('INSERT INTO steps VALUES(?,?,?)').run(idx, type, Buffer.concat([Buffer.from([8, 17, 0, 255]), Buffer.from(text)]));
  const got: unknown[] = []; const errors: unknown[] = [];
  const watch = (id = 's1') => { const w = watchAntigravity(home, id, r => { got.push(r); }, 10, e => { errors.push(e); }); closers.push(() => w.stop()); return w; };
  return { step, got, errors, watch };
}

it('Antigravity 闷头重试时从它的会话库读出来：只报这一轮新出的，别的错误不算', () => {
  const { step, got, watch } = agySession();
  step(1, 17, agy.s503);
  const w = watch();
  step(2, 17, 'denied by pre-tool hook'); step(3, 15, agy.s503); step(4, 17, agy.cut); step(5, 17, agy.s503); step(6, 17, agy.s502);
  vi.advanceTimersByTime(30);
  expect(got).toEqual([{ text: '和上游断了', status: null }, { text: '上游报错 503', status: 503 }, { text: '上游报错 502', status: 502 }]);
  w.stop(); step(7, 17, agy.cut); vi.advanceTimersByTime(30);
  expect(got).toHaveLength(3);
});

it('Antigravity 放弃了从会话库最后一行认：断过又接上的不算，最后一拍的重试也补报', () => {
  const { step, got, watch } = agySession();
  step(1, 14, '任务'); const w = watch();
  step(2, 17, agy.cut); step(3, 15, '接上了，做完了');
  expect(w.gaveUp()).toBe(false);
  step(4, 17, agy.gaveUp);
  expect(w.gaveUp()).toBe(true);
  step(5, 14, '接着做'); expect(w.gaveUp()).toBe(false);
  step(6, 17, agy.s503); step(7, 17, agy.gaveUp503);
  expect(w.gaveUp()).toBe(true);
  expect(got).toEqual([{ text: '和上游断了', status: null }, { text: '上游报错 503', status: 503 }]);
});

it('Antigravity 的会话库找不到：不算放弃，留一条错误', () => {
  const { errors, watch } = agySession();
  expect(watch('搬走了').gaveUp()).toBe(false);
  expect(errors).toHaveLength(1);
});
