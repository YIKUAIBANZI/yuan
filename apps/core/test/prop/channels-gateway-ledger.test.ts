/* eslint-disable @typescript-eslint/no-non-null-assertion -- 下标和查找都在剧本自己造出来的范围里 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { BrainPermits } from '../../src/agent/brain/permits.ts';
import { createGateway } from '../../src/channels/gateway.ts';
import type { ChannelManager } from '../../src/channels/manager.ts';
import { addApproval } from '../../src/ledger/inbox.ts';
import { yuanFixture } from '../agent-helpers.ts';
import { everyOne, forAll, product } from './kit.ts';

const binding = () => ({ owner_id: 'o', chat_id: 'c', context_token: null });

it('回短码总是决定那张唯一在等的卡，不管前台卡和工人卡各处在什么状态', async () => {
  const f = yuanFixture();
  const db = f.ledger.db;
  const manager = { binding, refresh: () => {} } as unknown as ChannelManager;
  const states = ['none', 'pending', 'approved', 'denied', 'expired'] as const;
  // 两张同时在等不会同码（出码时避开），不在定义域里。
  const domain = [...product(states, states, ['批', '拒'] as const, [true, false])].filter(([a, b]) => !(a === 'pending' && b === 'pending'));
  let n = 0;
  let decided = 0;
  const results: { key: unknown; got: unknown; want: unknown }[] = [];
  for (const [front, worker, verb, ticketEnded] of domain) {
    for (const t of ['approvals', 'brain_permissions']) db.prepare(`DELETE FROM ${t}`).run();
    const permits = new BrainPermits(f.ledger);
    const receive = createGateway({ ledger: f.ledger, writer: f.writer, yuan: f.yuan, emit: () => {}, manager, onDecided: () => {}, permits });
    const abort = new AbortController();
    let code = 'K7';
    if (front !== 'none') {
      void permits.approve({ brain: 'claude', channel: 'web', turnId: 't', tool: 'Bash', detail: 'ls' }, abort.signal);
      const card = permits.pending()[0]!;
      code = card.short_code;
      if (front === 'approved') permits.decide(card.id, 'approve', 'web');
      if (front === 'denied') permits.decide(card.id, 'reject', 'web');
      if (front === 'expired') abort.abort();
    }
    if (worker !== 'none') {
      const tkt = `tkt-${++n}`;
      db.prepare("INSERT INTO tickets (id,title,goal,status,mandate,created_at,updated_at) VALUES (?,'t','g','waiting_user','{}','now','now')").run(tkt);
      const approvalId = addApproval(f.ledger, tkt, 'steer_action', { text: '推', categories: ['push'] });
      db.prepare('UPDATE approvals SET short_code=?,status=? WHERE id=?').run(code, worker, approvalId);
      if (worker === 'pending' && ticketEnded) db.prepare("UPDATE tickets SET status='ended' WHERE id=?").run(tkt);
    }
    await receive({ channel: 'telegram', platformMsgId: `p${results.length}`, sender: 'o', senderLabel: 'o', chatId: 'c', text: `${verb} ${code}`, files: [] });
    const read = (table: string) => (db.prepare(`SELECT status FROM ${table} ORDER BY rowid DESC LIMIT 1`).get() as { status: string } | undefined)?.status ?? 'none';
    const to = verb === '批' ? 'approved' : 'denied';
    const workerWaiting = worker === 'pending' && !ticketEnded;
    const want = [front === 'pending' ? to : front, workerWaiting ? to : worker];
    results.push({ key: [front, worker, verb, ticketEnded], got: [read('brain_permissions'), read('approvals')], want });
    if (front === 'pending' || workerWaiting) decided++;
    abort.abort();
  }
  expect(everyOne(results, (r) => expect(r.got).toEqual(r.want))).toBe(96);
  // 前台在等 16 种、工人在等（任务没结束）16 种。
  expect(decided).toBe(24);
});

it('同一消息号无论并发几次、在哪一步失败，最后都恰好一条入站', async () => {
  const f = yuanFixture();
  const db = f.ledger.db;
  const dir = mkdtempSync(join(tmpdir(), 'yuan-prop-land-'));
  const voice = join(dir, 'v.ogg'); writeFileSync(voice, 'x');
  let gates: (() => void)[] = [];
  let failRefresh = 0;
  const manager = { binding, refresh: () => { if (failRefresh > 0) { failRefresh--; throw new Error('推不出去'); } } } as unknown as ChannelManager;
  const receive = createGateway({ ledger: f.ledger, writer: f.writer, yuan: { ...f.yuan, kick: () => {}, agentStatus: () => ({ turn_id: null }) } as never, emit: () => {}, manager, onDecided: () => {},
    transcribe: () => new Promise<string>((resolve, reject) => { gates.push(() => (gates.length % 2 ? resolve('好') : reject(new Error('没听清')))); }) });
  const tick = () => new Promise((r) => setImmediate(r));
  const broken = vi.fn();
  let run = 0;
  let concurrent = 0;
  let failures = 0;
  await forAll((d) => d.list(() => ({ op: d.pick(['deliver', 'deliver', 'deliver', 'voice', 'release', 'diskFail', 'refreshFail'] as const), id: d.int(0, 1) }), 1, 10), async (ops) => {
    const prefix = `r${++run}-`;
    gates = [];
    failRefresh = 0;
    db.exec('DROP TRIGGER IF EXISTS no_chat');
    const flights: Promise<unknown>[] = [];
    const inflight = [0, 0];
    const used = new Set<number>();
    const deliver = (id: number, withVoice: boolean) => {
      used.add(id);
      if (inflight[id]!++) concurrent++;
      flights.push(receive({ channel: 'telegram', platformMsgId: `${prefix}${id}`, sender: 'o', senderLabel: 'o', chatId: 'c', text: `<${prefix}${id}>`, files: withVoice ? [voice] : [] })
        .catch(() => { failures++; broken(); }).finally(() => { inflight[id]!--; }));
    };
    // 按正文数：消息号没贴上的半截行也算一条。
    const count = (id: number) => (db.prepare('SELECT COUNT(*) n FROM inbound WHERE instr(body,?)>0').get(`<${prefix}${id}>`) as { n: number }).n;
    for (const { op, id } of ops) {
      if (op === 'deliver') deliver(id, false);
      else if (op === 'voice') deliver(id, true);
      else if (op === 'release') gates.shift()?.();
      else if (op === 'refreshFail') failRefresh++;
      else db.exec("CREATE TRIGGER IF NOT EXISTS no_chat BEFORE INSERT ON inbound BEGIN SELECT RAISE(ABORT, 'disk full'); END");
      await tick();
      for (const k of used) expect(count(k)).toBeLessThanOrEqual(1);
    }
    // 故障过去、平台重推。
    db.exec('DROP TRIGGER IF EXISTS no_chat');
    failRefresh = 0;
    while (gates.length) { gates.shift()!(); await tick(); }
    await Promise.all(flights);
    for (const id of used) { deliver(id, false); await tick(); }
    await Promise.all(flights);
    for (const id of used) expect(count(id)).toBe(1);
  }, { runs: 150 });
  expect(concurrent).toBeGreaterThan(20);
  expect(failures).toBeGreaterThan(20);
});
