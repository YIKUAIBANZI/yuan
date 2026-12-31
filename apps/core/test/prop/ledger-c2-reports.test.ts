import { afterAll, expect, test } from 'vitest';
import { recordReport, stageReports } from '../../src/ledger/reports.ts';
import { decideApproval } from '../../src/ledger/approval-decide.ts';
import { requestSteer } from '../../src/ledger/steers.ts';
import { addApproval } from '../../src/ledger/inbox.ts';
import { bare } from './ledger-inv2-rig.ts';
import { planned } from '../plan-step.ts';
import { forAll } from './kit.ts';

const b = bare();
afterAll(() => { b.close(); });
const T0 = Date.UTC(2026, 11, 1);
const iso = (at: number) => new Date(at).toISOString();
const asgOf = (id: string) => (b.tickets.latest(id) as { id: string }).id;
let extra = 0;
/** 换一个工人接着做：同一张票同一会话多一轮。 */
function nextRound(id: string, status = 'running') {
  const a = b.tickets.latest(id) as { id: string; session_id: string; worker: string; node_id: string };
  b.run('INSERT INTO assignments(id,ticket_id,session_id,worker,node_id,status) VALUES(?,?,?,?,?,?)', `asg-x${++extra}`, id, a.session_id, a.worker, a.node_id, status);
}
const setTicket = (id: string, status: string, at: number, outcome: string | null = null) => b.run('UPDATE tickets SET status=?,outcome=?,updated_at=? WHERE id=?', status, outcome, iso(at), id);
const reports = () => b.all<{ body: string }>("SELECT body FROM inbound WHERE source='report' ORDER BY rowid").map((r) => r.body);

test('只有开工不发摘要，五分钟内不为没变的状态句再发，每个事实最终记为已汇报', async () => {
  const names = ['甲单', '乙单', '丙单'];
  const ids = names.map((n) => b.plain(n).id);
  const hit = { startOnly: 0, soonAgain: 0, held: 0, progressOnly: 0 };
  await forAll((d) => d.list((x) => ({ op: x.pick(['start', 'start', 'stuck', 'stuck', 'again', 'done', 'progress', 'chatter'] as const), t: x.int(0, 2), wait: x.pick([1, 1000, 41_000, 120_000, 400_000, 960_000]) }), 2, 16), (steps) => b.scratch(() => {
    const state = new Map(ids.map((id) => [id, 'running']));
    for (const id of ids) { setTicket(id, 'running', T0); b.run("UPDATE assignments SET status='running' WHERE ticket_id=?", id); }
    let now = T0; let prev: { at: number; text: string; state: Map<string, string> } | undefined;
    const startedSince = new Set<string>(); let n = 0; let seen = 0;
    const finished = new Map(ids.map((id) => [id, [] as string[]]));
    const tick = () => {
      const unreported = b.all<{ category: string; ticket_id: string }>('SELECT category,ticket_id FROM report_facts WHERE reported_at IS NULL');
      const stuckBefore = b.all("SELECT 1 FROM report_facts WHERE category='blocked'").length;
      stageReports(b.ledger, now);
      const batches = b.all<{ fact_ids: string; text: string }>('SELECT fact_ids,text FROM report_batches ORDER BY rowid');
      if (batches.length === seen) {
        if (unreported.length && unreported.every((f) => f.category === 'milestone' && state.get(f.ticket_id) !== 'ended')) hit.startOnly++;
        if (b.all("SELECT 1 FROM report_facts WHERE category='blocked'").length > stuckBefore) hit.held++;
        return;
      }
      expect(batches.length).toBe(seen + 1); seen++;
      const batch = batches.at(-1) as { fact_ids: string; text: string };
      const facts = b.all<{ category: string; ticket_id: string }>('SELECT category,ticket_id FROM report_facts WHERE id IN (SELECT value FROM json_each(?))', batch.fact_ids);
      const worth = facts.filter((f) => !(f.category === 'milestone' && state.get(f.ticket_id) !== 'ended'));
      expect(worth.length, `只有开工却发了：${batch.text}`).toBeGreaterThan(0);
      // 光是进展就开口的，一定说得出刚做完了什么。
      if (worth.every((f) => f.category === 'progress')) { hit.progressOnly++; expect(batch.text).toContain('刚做完'); }
      if (prev && now - prev.at < 5 * 60_000) {
        hit.soonAgain++;
        const p = prev;
        // 新做完的一步本身就是新东西。
        expect(worth.some((f) => (f.category === 'progress' && batch.text.includes('刚做完')) || !p.text.includes(`${names[ids.indexOf(f.ticket_id)]} `) || p.state.get(f.ticket_id) !== state.get(f.ticket_id) || startedSince.has(f.ticket_id)), `没有新东西却又发：${p.text} -> ${batch.text}`).toBe(true);
      }
      prev = { at: now, text: batch.text, state: new Map(state) }; startedSince.clear();
    };
    for (const s of steps) {
      now += s.wait; const id = ids[s.t] as string; const key = `k${++n}`;
      if (state.get(id) !== 'ended') {
        if (s.op === 'start') { nextRound(id); setTicket(id, 'running', now); state.set(id, 'running'); startedSince.add(id); recordReport(b.ledger, key, id, 'milestone', now); }
        else if (s.op === 'stuck') { setTicket(id, 'waiting_user', now); state.set(id, 'waiting_user'); }
        else if (s.op === 'again' && state.get(id) === 'waiting_user') { nextRound(id, 'completed'); }
        else if (s.op === 'done') { setTicket(id, 'ended', now, 'done'); state.set(id, 'ended'); }
        else if (s.op === 'progress') { const done = finished.get(id) as string[]; done.push(`步${n}`); planned(b, id, done, { at: now }); }
        else if (s.op === 'chatter') recordReport(b.ledger, key, id, 'progress', now);
      }
      tick();
    }
    now += 1000;
    for (const id of ids) if (state.get(id) !== 'ended') { setTicket(id, 'ended', now, 'done'); state.set(id, 'ended'); }
    tick();
    expect(b.all('SELECT * FROM report_facts WHERE reported_at IS NULL')).toEqual([]);
  }), { runs: 90 });
  expect(Object.entries(hit).filter(([, n]) => n <= 3)).toEqual([]);
});

test('主人批、拒、补话到工人重起之前，不汇报卡住', async () => {
  const id = b.plain('改版').id;
  const OPS = ['ask', 'askGrant', 'approve', 'reject', 'steer', 'restart', 'stall', 'cancelling'] as const;
  const hit = { resumingChecked: 0, stalledReported: 0 };
  await forAll((d) => d.list((x) => x.pick(OPS), 2, 12), (ops) => b.scratch(() => {
    b.run("UPDATE sessions SET external_id='ext'");
    b.run("UPDATE assignments SET status='running' WHERE ticket_id=?", id); setTicket(id, 'running', T0);
    let now = T0; let acted = false; const open: string[] = [];
    const facts = () => b.all("SELECT 1 FROM report_facts WHERE category='blocked'").length;
    for (const [i, op] of ops.entries()) {
      now += 400_000;
      const stopped = b.tickets.get(id)?.status === 'waiting_user';
      const stall = () => { b.run("UPDATE assignments SET status='completed' WHERE ticket_id=?", id); setTicket(id, 'waiting_user', now); };
      if (op === 'ask') { open.push(addApproval(b.ledger, id, 'worker_permission', { assignment_id: asgOf(id), action: 'push' })); stall(); }
      else if (op === 'askGrant') { open.push(addApproval(b.ledger, id, 'task_grant', { action: 'task_grant', assignment_id: asgOf(id), grant: { can: 'login' }, scope: 'ticket', why: 'w', targets: ['gh'], text: '用登录' })); stall(); }
      else if (op === 'stall') stall();
      else if (op === 'approve' || op === 'reject') {
        const approval = open.shift();
        if (approval) {
          const before = b.all('SELECT 1 FROM steers').length;
          decideApproval(b.ledger, approval, op, 'board');
          // 批推送是 core 自己去执行，不经补话；只有带出话来的决定才会让工人重起。
          if (b.all('SELECT 1 FROM steers').length > before) acted = true;
        }
      }
      else if (op === 'steer') { requestSteer(b.ledger, { ticketId: id, source: 'card', text: '接着', op: `s${i}` }); acted = true; }
      else if (op === 'cancelling') b.run("UPDATE steers SET status='cancelling' WHERE status='recorded'");
      else { b.run("UPDATE steers SET status='delivered' WHERE status IN ('recorded','cancelling')"); nextRound(id); setTicket(id, 'running', now); acted = false; }
      const before = facts(); const said = reports().length;
      stageReports(b.ledger, now);
      if (acted && (stopped || b.tickets.get(id)?.status === 'waiting_user')) {
        hit.resumingChecked++;
        expect(facts()).toBe(before);
        for (const text of reports().slice(said)) expect(text).not.toContain('卡住');
      } else if (facts() > before) hit.stalledReported++;
    }
  }), { runs: 70 });
  expect(hit.resumingChecked).toBeGreaterThan(25);
  expect(hit.stalledReported).toBeGreaterThan(25);
});

