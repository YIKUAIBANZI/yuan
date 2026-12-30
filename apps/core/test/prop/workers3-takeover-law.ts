import { expect } from 'vitest';
import { resumeDueQuota } from '../../src/workers/quota-resume.ts';
import { parseWorkerQuota, WorkerQuotaError } from '../../src/workers/quota.ts';
import { present } from '../helpers.ts';
import { forAll } from './kit.ts';
import { takeoverRig } from './workers3-takeover-rig.ts';

const RAW = "You've hit your weekly limit · resets Nov 10 at 3am";

/** 两个种子分在两个文件里跑，单个文件才不超时。 */
export async function takeoverLaw(seed: number) {
  const r = takeoverRig(); const { f } = r;
  const seen = { handed: 0, withSteers: 0, parkedSwitch: 0, liveSwitch: 0, due: 0 };
  let n = 0;
  const ops = ['say', 'say', 'quota', 'quota', 'switch', 'switch', 'switch', 'quota-switch', 'quota-switch', 'say-run', 'due', 'run'] as const;
  await forAll((g) => g.list(() => ({ op: g.pick(ops), to: g.int(0, 2) }), 3, 8), async (sequence) => {
    r.clear();
    f.ledger.db.prepare("DELETE FROM worker_events WHERE kind='worker_quota'").run();
    const id = f.tickets.dispatch(`t${n++}`, { title: 't', goal: 'g', repo: f.repo, worker: 'fake', threadId: 'thr-main', nodeId: 'mac', completion: [] }).id;
    const tickets = () => f.ledger.db.prepare('SELECT COUNT(*) FROM tickets').pluck().get();
    const before = tickets();
    const hit = new Set<string>();
    const said: string[] = []; let lastWorker = ''; let progress = '';
    // 停掉的那几轮留下的效果不算：跑到它们只会回「已结束」。
    const turns = () => f.effects().filter((e) => ['start_assignment', 'resume'].includes(e.kind) && e.status === 'pending' && (JSON.parse(e.payload) as { ticketId: string }).ticketId === id
      && ['queued', 'starting'].includes(f.tickets.assignment((JSON.parse(e.payload) as { assignmentId: string }).assignmentId).status));
    const start = async () => {
      const next = turns()[0]; if (!next) return;
      const worker = present(f.tickets.latest(id)).worker; const from = r.inputs.length;
      await f.runner.execute(next); f.ledger.db.prepare("UPDATE effects SET status='done' WHERE id=?").run(next.id);
      if (r.inputs.length === from) return;
      const prompt = present(r.inputs.at(-1)).prompt;
      if (lastWorker && worker !== lastWorker) {
        for (const text of [...said, progress]) expect(prompt, `${lastWorker} → ${worker}`).toContain(text);
        seen.handed++; if (said.length) seen.withSteers++;
      }
      lastWorker = worker; progress = `进度P${r.inputs.length}完`;
    };
    // 连着走的两步拆开算，每一步后面都查一遍。
    const steps = sequence.flatMap(({ op, to }) => op === 'quota-switch' ? [{ op: 'quota', to }, { op: 'switch', to }] : op === 'say-run' ? [{ op: 'say', to }, { op: 'run', to }] : [{ op, to }]);
    await start();
    for (const { op, to } of steps) {
      const ticket = present(f.tickets.get(id)); if (ticket.status === 'ended') break;
      const a = present(f.tickets.latest(id));
      if (op === 'say') {
        const text = `主人补话${said.length}号。`;
        const res = await r.tool('steer_task', { ticket_id: id, text }) as { status?: string };
        expect(res.status).toBe('recorded'); said.push(text);
        await r.run(id, 'send_steer');
      } else if (op === 'quota') {
        const live = r.current(); if (!live || a.status !== 'running') continue;
        hit.add(a.worker); r.clear(); live.fail(new WorkerQuotaError(present(parseWorkerQuota(RAW) ?? undefined))); await r.settle(id);
      } else if (op === 'switch') {
        const worker = ['fake', 'other', 'third'][to] as string; const parked = ticket.status === 'waiting_user';
        const res = await r.tool('takeover_task', { ticket_id: id, worker });
        // 停着的单换给一个没撞过限的别人，没有理由拒绝。
        if (parked && worker !== a.worker && !hit.has(worker)) expect(res.ok, String(res.text)).toBe(true);
        if (!res.ok) continue;
        expect(res.ticket_id).toBe(id);
        if (parked) seen.parkedSwitch++;
        else if (await r.run(id, 'send_cancel')) { seen.liveSwitch++; await r.settle(id); }
      } else if (op === 'due') {
        if (resumeDueQuota(f.ledger, new Date('2030-01-01'), f.workers.workers).includes(id)) seen.due++;
        // 到点续的只能是最后换上的那个工人。
        expect(present(f.tickets.latest(id)).worker).toBe(a.worker);
      } else await start();
      expect(tickets()).toBe(before);
      expect(turns().length, op).toBeLessThanOrEqual(1);
      // 有一轮排着或在跑时，到点不会再给它加一轮。
      resumeDueQuota(f.ledger, new Date('2000-01-01'), f.workers.workers);
      expect(f.ledger.db.prepare("SELECT COUNT(*) FROM assignments WHERE ticket_id=? AND status IN ('queued','starting','running')").pluck().get(id), op).toBeLessThanOrEqual(1);
    }
    await start();
    // 收掉还活着的这一轮，别带进下一个例子。
    const live = r.current(); if (live && present(f.tickets.latest(id)).status === 'running') { live.end({ stopReason: 'end_turn', lastMessage: '好了' }); await r.settle(id); }
    f.ledger.db.prepare("UPDATE effects SET status='done' WHERE json_extract(payload,'$.ticketId')=?").run(id);
    f.ledger.db.prepare("UPDATE tickets SET status='ended' WHERE id=?").run(id);
  }, { runs: 7, seed });
  for (const count of [seen.handed, seen.parkedSwitch + seen.liveSwitch]) expect(count).toBeGreaterThan(0);
  return seen;
}
