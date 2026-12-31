import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, expect, test } from 'vitest';
import { vendorError } from '../../src/agent/brain/failure.ts';
import { zeroUsage } from '../../src/agent/brain/types.ts';
import { listInbox } from '../../src/ledger/inbox.ts';
import { recordReport, stageReports } from '../../src/ledger/reports.ts';
import { logCall } from '../../src/log.ts';
import { ROLES } from '../../src/metrics/calls.ts';
import { bare } from './ledger-inv2-rig.ts';
import { planned } from '../plan-step.ts';
import { everyOne, forAll, product } from './kit.ts';

const b = bare();
afterAll(() => { b.close(); });
const KEY = 'sk-test-abcdef123456';
const logs = () => readdirSync(join(b.dir, 'logs')).map((n) => readFileSync(join(b.dir, 'logs', n), 'utf8')).join('');

// 要主人动手的和过一会儿自己会好的，分别列死：这就是标准，不照着代码的判法写。
const OWNER = [[401, 'invalid api key'], [402, 'Insufficient Balance'], [403, 'AllocationQuota.FreeTierOnly'], [404, 'model not found'], [400, 'Arrearage: account overdue'], [429, 'insufficient_quota']] as const;
const PASSING = [[429, 'rate limit reached'], [500, 'internal error'], [502, 'bad gateway'], [503, 'overloaded'], [null, 'fetch failed'], [400, 'context too long']] as const;

test('平台报错的原话进日志且不带密钥', () => {
  let n = 0;
  everyOne(product([...OWNER, ...PASSING], [false, true]), ([[status, said], echo]) => {
    const words = `${said} req-${++n}`;
    const raw = `${status === null ? '' : `${status}: `}{"message":"${words}${echo ? ` for ${KEY}` : ''}","type":"x"}`;
    const error = vendorError(raw, KEY);
    logCall(b.ledger, b.dir, 'Asia/Shanghai', { turn_id: `t${n}`, episode_id: null, role: ROLES.judge, provider: 'raw', model: 'm', attempt: 1, usage: zeroUsage(), ttft_ms: null, duration_ms: 1, stop_reason: 'error', error_status: status, error });
    expect(logs()).toContain(words);
    expect(logs()).not.toContain(KEY);
  });
  expect(n).toBe(24);
});

test('要主人处理的错每段故障恰好一张卡，答上了自己收，过一会儿就好的不出卡', async () => {
  let raised = 0; let recovered = 0; let quiet = 0;
  await forAll((d) => d.list((x) => ({ provider: x.pick(['deepseek', 'dashscope']), call: x.pick(['ok', 'owner', 'passing', 'close'] as const), n: x.int(0, 5) }), 1, 12), (steps) => b.scratch(() => {
    const open = new Set<string>(); const dismissed = new Set<string>();
    for (const [i, s] of steps.entries()) {
      if (s.call === 'close') { b.run("UPDATE inbox_items SET status='resolved' WHERE json_extract(body,'$.provider')=?", s.provider); if (open.delete(s.provider)) dismissed.add(s.provider); }
      else {
        const [status, error] = s.call === 'ok' ? [null, undefined] : (s.call === 'owner' ? OWNER : PASSING)[s.n] as readonly [number | null, string];
        logCall(b.ledger, b.dir, 'Asia/Shanghai', { turn_id: `t${i}`, episode_id: null, role: ROLES.judge, provider: s.provider, model: 'm', attempt: 1, usage: zeroUsage(), ttft_ms: null, duration_ms: 1,
          stop_reason: s.call === 'ok' ? 'stop' : 'error', error_status: status, ...(error && { error }) }, new Date(Date.UTC(2026, 11, 1) + i * 1000));
        if (s.call === 'ok') { if (open.delete(s.provider)) recovered++; dismissed.delete(s.provider); }
        else if (s.call === 'owner') { if (!dismissed.has(s.provider)) { open.add(s.provider); raised++; } }
        else quiet++;
      }
      const cards = listInbox(b.ledger).map((c) => (c.body as { provider: string }).provider).filter((p) => p !== 'raw');
      expect(cards.sort()).toEqual([...open].sort());
    }
  }), { runs: 80 });
  for (const n of [raised, recovered, quiet]) expect(n).toBeGreaterThan(20);
});

const tickets = ['甲', '乙'].map((title) => b.plain(title));

test('同一对话里没有新情况不重发同一句汇报，压下去的进展照样记成已汇报', async () => {
  let sent = 0; let suppressed = 0; let resent = 0; let stepped = 0;
  await forAll((d) => d.list((x) => ({ op: x.pick(['step', 'step', 'progress', 'progress', 'blocked', 'milestone', 'stall', 'run'] as const), t: x.int(0, 1), wait: x.pick([0, 1000, 61_000, 240_000, 360_000]) }), 4, 18), (steps) => b.scratch(() => {
    let now = Date.UTC(2026, 11, 1);
    for (const t of tickets) { b.run("UPDATE tickets SET status='running' WHERE id=?", t.id); b.run("UPDATE assignments SET status='running' WHERE ticket_id=?", t.id); }
    const finished = new Map(tickets.map((t) => [(t as { id: string }).id, [] as string[]]));
    const reports = () => b.all<{ text: string; fact_ids: string; created_at: string }>('SELECT r.text,r.fact_ids,i.created_at FROM report_batches r JOIN inbound i ON i.id=r.inbound_id ORDER BY i.rowid');
    for (const [n, s] of steps.entries()) {
      now += s.wait;
      const id = (tickets[s.t] as { id: string }).id;
      if (s.op === 'stall' || s.op === 'run') b.run('UPDATE tickets SET status=?,updated_at=? WHERE id=?', s.op === 'stall' ? 'waiting_user' : 'running', new Date(now).toISOString(), id);
      else if (s.op === 'step') { const done = finished.get(id) as string[]; done.push(`步${n}。`); planned(b, id, done, { at: now }); }
      else recordReport(b.ledger, `f${n}`, id, s.op, now);
      const before = reports();
      stageReports(b.ledger, now, { digest_every_min: 1 });
      const after = reports();
      const said = after.map((r) => r.text).join('\n');
      const unsaid = (ticket: string) => (finished.get(ticket) as string[]).filter((step) => !said.includes(`「${step.replace('。', '，')}」`));
      // 留着没收口的进展，一定是还有做完了没说的步骤；别的当场收口。
      const held = b.all<{ ticket_id: string }>("SELECT ticket_id FROM report_facts WHERE category='progress' AND reported_at IS NULL");
      for (const f of held) expect(unsaid(f.ticket_id).length).toBeGreaterThan(0);
      // 一步最多说一次。
      for (const done of finished.values()) for (const step of done) expect(said.split(`「${step.replace('。', '，')}」`).length).toBeLessThan(3);
      if (after.length === before.length) {
        if (s.op === 'progress' && !held.some((f) => f.ticket_id === id)) suppressed++;
        continue;
      }
      sent++;
      const last = before.at(-1); const latest = after.at(-1) as (typeof after)[number];
      const kinds = (JSON.parse(latest.fact_ids) as number[]).map((f) => b.all<{ category: string }>('SELECT category FROM report_facts WHERE id=?', f)[0]?.category);
      // 没有卡住、只有进展和开工的汇报，一定说得出刚做完了什么。
      if (!kinds.includes('blocked')) { stepped++; expect(latest.text).toContain('刚做完'); }
      if (last?.text !== latest.text) continue;
      resent++;
      expect(kinds.some((c) => c === 'blocked')).toBe(true);
      const restarted = b.all("SELECT 1 FROM report_facts WHERE category='milestone' AND at>?", Date.parse(last.created_at)).length > 0;
      expect(restarted || now - Date.parse(last.created_at) >= 300_000).toBe(true);
    }
  }), { runs: 110 });
  for (const n of [sent, suppressed, resent, stepped]) expect(n).toBeGreaterThan(20);
});
