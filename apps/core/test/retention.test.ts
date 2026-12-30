import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { taskTranscript } from '@yuan/shared';
import { createCore } from '../src/start.ts';
import { Ledger } from '../src/ledger/db.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { dailyRetention, pruneLedger } from '../src/ledger/retention.ts';
import { createBackup } from '../src/ops/backup.ts';
import { notifications } from '../src/recents/notifications.ts';
import { saveConfig, testConfig, waitFor } from './helpers.ts';

const NOW = new Date('2026-12-23T04:00:00.000Z');
const ago = (days: number, ms = 0) => new Date(NOW.getTime() - days * 86_400_000 - ms).toISOString();
/** 同一时刻的东八区写法：按字面比大小会比错。 */
const east = (iso: string) => new Date(Date.parse(iso) + 8 * 3_600_000).toISOString().replace('Z', '+08:00');

const open: Ledger[] = [];
afterEach(() => { for (const l of open.splice(0)) if (l.db.open) l.close(); });
function fresh(dir = mkdtempSync(join(tmpdir(), 'yuan-retention-'))) {
  const ledger = new Ledger(dir); open.push(ledger);
  return { dir, ledger, db: ledger.db };
}
const ids = (ledger: Ledger, table: string, column = 'id') => (ledger.db.prepare(`SELECT ${column} AS id FROM ${table} ORDER BY rowid`).all() as { id: string | number }[]).map((r) => r.id);

function session(ledger: Ledger, id: string, expires: string, revoked: string | null = null) {
  ledger.db.prepare('INSERT INTO board_sessions (id,token_hash,created_at,expires_at,revoked_at) VALUES (?,?,?,?,?)').run(id, `h-${id}`, ago(400), expires, revoked);
}
function nonce(ledger: Ledger, id: string, sessionId: string, issued: string) {
  ledger.db.prepare("INSERT INTO card_nonces (nonce_hash,session_id,card_kind,card_id,action_digest,issued_at) VALUES (?,?,'approval','a','d',?)").run(id, sessionId, issued);
}
function effect(ledger: Ledger, op: string, created: string, status = 'done', kind = 'channel_send') {
  ledger.db.prepare('INSERT INTO effects (id,op_id,kind,payload,status,created_at) VALUES (?,?,?,?,?,?)').run(`eff-${op}`, op, kind, '{}', status, created);
}
function quota(ledger: Ledger, who: string, window: string, at: string) {
  return Number(ledger.db.prepare('INSERT INTO quota_samples (who,window,used_pct,at) VALUES (?,?,1,?)').run(who, window, at).lastInsertRowid);
}

it('看板令牌：发出超过 30 天或会话已失效的删掉，有效会话的新令牌留着', () => {
  const { ledger } = fresh();
  session(ledger, 'live', ago(-30)); session(ledger, 'expired', ago(1)); session(ledger, 'revoked', ago(-30), ago(1));
  nonce(ledger, 'old', 'live', ago(30, 1000)); nonce(ledger, 'old-east', 'live', east(ago(30, 1000)));
  nonce(ledger, 'edge', 'live', ago(30, -1000)); nonce(ledger, 'edge-east', 'live', east(ago(30, -1000)));
  nonce(ledger, 'of-expired', 'expired', ago(1)); nonce(ledger, 'of-revoked', 'revoked', ago(1));
  expect(pruneLedger(ledger, NOW)).toMatchObject({ card_nonces: 4 });
  expect(ids(ledger, 'card_nonces', 'nonce_hash')).toEqual(['edge', 'edge-east']);
});

it('看板会话：过期或撤销超过 90 天且名下没有令牌才删', () => {
  const { ledger } = fresh();
  session(ledger, 'expired-old', ago(91)); session(ledger, 'expired-new', ago(89));
  session(ledger, 'revoked-old', ago(-30), ago(91)); session(ledger, 'revoked-new', ago(-30), ago(89));
  session(ledger, 'live', ago(-30));
  // 名下的旧令牌同一拍先删掉，会话跟着走，外键不拦。
  nonce(ledger, 'n', 'expired-old', ago(100));
  expect(pruneLedger(ledger, NOW)).toMatchObject({ board_sessions: 2 });
  expect(ids(ledger, 'board_sessions')).toEqual(['expired-new', 'revoked-new', 'live']);
});

it('外部动作：只删超过 90 天、做完了的发消息', () => {
  const { ledger, db } = fresh();
  effect(ledger, 'send:turn-old', ago(91)); effect(ledger, 'react:turn-old:e', east(ago(91))); effect(ledger, 'approval-ask:a', ago(91)); effect(ledger, 'brain-permit:p', ago(91));
  effect(ledger, 'send:turn-new', ago(89));
  for (const status of ['pending', 'inflight', 'failed']) effect(ledger, `send:turn-${status}`, ago(200), status);
  effect(ledger, 'files:tkt:in', ago(200));
  effect(ledger, 'send:turn-file', ago(200));
  db.prepare("UPDATE effects SET payload=? WHERE op_id='send:turn-file'").run(JSON.stringify({ via: 'telegram', text: '给你', files: ['/x/a.md'] }));
  // 失败通知按同一轮已有几条编号，删一部分会让下一条撞号被吞。
  effect(ledger, 'fail:turn-x:1', ago(200));
  effect(ledger, 'dispatch:x', ago(200), 'done', 'start_assignment'); effect(ledger, 'steer:x', ago(200), 'done', 'send_steer');
  // 提醒的「已送达渠道」照着这行看。
  db.prepare("INSERT INTO schedules (id,name,prompt,kind,at,next_at,enabled,created_at,updated_at,purpose,notification_key) VALUES ('sch','喝水','喝水','once',?,?,0,?,?,'reminder','k')").run(ago(100), ago(100), ago(100), ago(100));
  db.prepare("INSERT INTO schedule_runs (id,schedule_id,due_at,status,turn_id) VALUES ('run','sch',?,'sent','turn-remind')").run(ago(100));
  effect(ledger, 'send:turn-remind', ago(100));
  db.prepare("UPDATE effects SET result=? WHERE op_id='send:turn-remind'").run(JSON.stringify({ sent_via: 'telegram' }));
  const before = notifications(ledger);
  expect(before.map((n) => n.state)).toEqual(['已送达渠道']);
  expect(pruneLedger(ledger, NOW)).toMatchObject({ effects: 4 });
  expect(ids(ledger, 'effects', 'op_id')).toEqual(['send:turn-new', 'send:turn-pending', 'send:turn-inflight', 'send:turn-failed', 'files:tkt:in', 'send:turn-file', 'fail:turn-x:1', 'dispatch:x', 'steer:x', 'send:turn-remind']);
  expect(notifications(ledger)).toEqual(before);
});

it('额度读数：超过 90 天的删掉，每家每个窗口留最新一条', () => {
  const { ledger } = fresh();
  quota(ledger, 'codex', 'primary', ago(200)); const latest = quota(ledger, 'codex', 'primary', ago(150));
  const other = quota(ledger, 'codex', 'secondary', ago(300));
  quota(ledger, 'claude', 'primary', ago(91)); const edge = quota(ledger, 'claude', 'primary', ago(89)); const now = quota(ledger, 'claude', 'primary', ago(1));
  expect(pruneLedger(ledger, NOW)).toMatchObject({ quota_samples: 2 });
  expect(ids(ledger, 'quota_samples')).toEqual([latest, other, edge, now]);
});

it('大脑的工具收据：回完、没吭声、停掉的轮结束超过 7 天才删；失败、打断、在跑的轮一直留着', () => {
  const { ledger, db } = fresh();
  const call = (id: string, status: string, ended: string | null) => {
    db.prepare("INSERT INTO turns (id,via,source,status,started_at,ended_at) VALUES (?,'web','owner',?,?,?)").run(id, status, ago(100), ended);
    db.prepare("INSERT INTO brain_tool_calls (turn_id,call_key,ordinal,tool,args,result) VALUES (?,'k',1,'read','{}','结果')").run(id);
  };
  for (const status of ['replied', 'silent', 'stopped']) { call(`${status}-old`, status, ago(8)); call(`${status}-new`, status, ago(6)); }
  call('old-east', 'replied', east(ago(7, 1000))); call('edge-east', 'replied', east(ago(7, -1000)));
  call('failed', 'failed', ago(100)); call('interrupted', 'interrupted', ago(100)); call('running', 'running', null);
  expect(pruneLedger(ledger, NOW)).toMatchObject({ brain_tool_calls: 4 });
  expect(ids(ledger, 'brain_tool_calls', 'turn_id')).toEqual(['replied-new', 'silent-new', 'stopped-new', 'edge-east', 'failed', 'interrupted', 'running']);
});

function board() {
  const r = fresh();
  const tickets = new Tickets(r.ledger);
  const dispatch = (op: string) => {
    const t = tickets.dispatch(op, { title: op, goal: op, repo: null, taskDir: r.dir, worker: 'fake', threadId: 'thr-main', nodeId: 'mac', completion: [] });
    return { ticket: t.id, assignment: tickets.latest(t.id)?.id as string };
  };
  const add = (assignment: string, kind: string, at = ago(100), payload: object = {}) => Number(r.db.prepare('INSERT INTO worker_events (assignment_id,kind,payload,at) VALUES (?,?,?,?)').run(assignment, kind, JSON.stringify(payload), at).lastInsertRowid);
  const end = (ticket: string) => r.db.prepare("UPDATE tickets SET status='ended',outcome='done' WHERE id=?").run(ticket);
  const views = () => ({
    list: tickets.list(), after: tickets.eventsAfter(0, 500), cursor: tickets.workerEventCursor(),
    transcripts: tickets.list().map((t) => taskTranscript(tickets.eventsForTicket(t.id, 0, 500).events)),
  });
  return { ...r, tickets, dispatch, add, end, views };
}
const chunk = { content: { text: '话' } };

it('工人事件：只删结束的票里超过 90 天、连着刷的思考更新，看板读到的和删之前一样', () => {
  const b = board();
  const done = b.dispatch('done'); const running = b.dispatch('running');
  const kept: number[] = []; const gone: number[] = [];
  kept.push(b.add(done.assignment, 'message_chunk', ago(100), chunk));
  kept.push(b.add(done.assignment, 'thought'));
  gone.push(b.add(done.assignment, 'thought'), b.add(done.assignment, 'thought', east(ago(100))));
  kept.push(b.add(done.assignment, 'message_chunk', ago(100), chunk));
  kept.push(b.add(done.assignment, 'thought'));
  kept.push(b.add(done.assignment, 'tool_call', ago(100), { toolCallId: 'c', title: 'ls' }));
  kept.push(b.add(done.assignment, 'tool_result', ago(100), { toolCallId: 'c', title: 'ls -a' }), b.add(done.assignment, 'tool_result', ago(100), { toolCallId: 'c', status: 'completed' }));
  kept.push(b.add(done.assignment, 'plan'), b.add(done.assignment, 'plan'));
  kept.push(b.add(done.assignment, 'thought'));
  gone.push(b.add(done.assignment, 'thought'));
  // 账本事件夹在中间不打断一串。
  kept.push(b.add(done.assignment, 'usage_update'));
  gone.push(b.add(done.assignment, 'thought'));
  kept.push(b.add(done.assignment, 'thought', ago(89)), b.add(done.assignment, 'thought', ago(1)));
  for (let i = 0; i < 3; i++) kept.push(b.add(running.assignment, 'thought'));
  b.end(done.ticket);

  const before = b.views();
  expect(pruneLedger(b.ledger, NOW)).toMatchObject({ worker_events: gone.length });
  expect(ids(b.ledger, 'worker_events')).toEqual(kept.sort((x, y) => x - y));
  expect(b.views()).toEqual(before);
});

it('工人事件：每个派工留最新一条思考，游标那行不动', () => {
  const b = board();
  const first = b.dispatch('one'); const second = b.dispatch('two');
  b.add(first.assignment, 'thought'); b.add(first.assignment, 'thought'); const last1 = b.add(first.assignment, 'thought');
  const head = b.add(second.assignment, 'thought'); b.add(second.assignment, 'thought'); const max = b.add(second.assignment, 'thought');
  b.end(first.ticket); b.end(second.ticket);
  pruneLedger(b.ledger, NOW);
  expect(ids(b.ledger, 'worker_events')).toEqual([1, last1, head, max]);
  expect(b.tickets.workerEventCursor()).toBe(max);
});

const logged = (dir: string) => readdirSync(join(dir, 'logs')).flatMap((n) => readFileSync(join(dir, 'logs', n), 'utf8').trim().split('\n')).map((l) => JSON.parse(l) as { type: string }).filter((e) => e.type === 'retention');

it('每天一次：当天备份之前不删；删完记条数；同一天不再跑；隔天、重启后照常', () => {
  const { dir, ledger } = fresh();
  let clock = NOW;
  const entries: object[] = [];
  const job = () => dailyRetention({ ledger, dataDir: dir, timezone: 'Asia/Shanghai', now: () => clock, log: (e) => entries.push(e) });
  const run = job();
  effect(ledger, 'send:turn-a', ago(91));
  createBackup({ dataDir: dir, timezone: 'Asia/Shanghai', reason: 'daily', now: new Date(ago(1)), db: ledger.db });
  run();
  expect(ids(ledger, 'effects')).toHaveLength(1);
  createBackup({ dataDir: dir, timezone: 'Asia/Shanghai', reason: 'daily', now: NOW, db: ledger.db });
  run();
  expect(ids(ledger, 'effects')).toHaveLength(0);
  expect(entries).toEqual([{ type: 'retention', table: 'effects', removed: 1 }]);

  effect(ledger, 'send:turn-b', ago(91));
  run();
  expect(ids(ledger, 'effects')).toHaveLength(1);
  // 重启：内存里的「今天做过」没了，再跑一次也只是删该删的。
  const again = job(); again(); again();
  expect(ids(ledger, 'effects')).toHaveLength(0);
  expect(entries).toHaveLength(2);

  effect(ledger, 'send:turn-c', ago(91));
  clock = new Date(NOW.getTime() + 86_400_000);
  again();
  expect(ids(ledger, 'effects')).toHaveLength(1);
  createBackup({ dataDir: dir, timezone: 'Asia/Shanghai', reason: 'daily', now: clock, db: ledger.db });
  again();
  expect(ids(ledger, 'effects')).toHaveLength(0);
});

it('core 起来后：等当天备份做成才清，记一行日志', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-retention-core-'));
  const config = testConfig(dir, 'http://127.0.0.1:1'); config.models.router = null; saveConfig(dir, config);
  const seed = fresh(dir);
  effect(seed.ledger, 'send:turn-old', '2020-01-01T00:00:00.000Z'); seed.ledger.close();
  const core = await createCore({ dataDir: dir, env: { HOME: dir, PATH: process.env.PATH }, port: 0, output: () => {}, backupIntervalMs: 50, dailyIntervalMs: 20 });
  const read = fresh(dir);
  try {
    await waitFor(() => ids(read.ledger, 'effects').length === 0, 10000);
    await new Promise((r) => setTimeout(r, 100));
    expect(logged(dir)).toEqual([{ type: 'retention', table: 'effects', removed: 1 }]);
  } finally { read.ledger.close(); await core.close(); }
});
