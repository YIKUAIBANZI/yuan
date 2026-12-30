import type { WorkerResult } from '@yuan/shared';
import { expect, it } from 'vitest';
import { requestSteer } from '../../src/ledger/steers.ts';
import { present, waitFor } from '../helpers.ts';
import { fixture } from '../m3-fixture.ts';
import { forAll } from './kit.ts';

function rig() {
  let refuse = false;
  let round: { end: (r?: Partial<WorkerResult>) => void; fail: (e: Error) => void } | undefined;
  const f = fixture('normal', async (input) => {
    if (refuse) throw new Error('起不来');
    input.onSession(input.externalId ?? 's-1');
    input.onEvent('init_verified', {});
    let end: (r?: Partial<WorkerResult>) => void = () => {}; let fail: (e: Error) => void = () => {};
    const result = new Promise<WorkerResult>((resolve, reject) => { end = (r = {}) => resolve({ stopReason: 'end_turn', lastMessage: '做完了。', ...r }); fail = reject; });
    void result.catch(() => {});
    round = { end, fail };
    return { pid: 0, command: 'fake', result, cancel: async () => end({ stopReason: 'cancelled', lastMessage: '' }), kill: async () => {} };
  });
  const seen = { joined: 0, firstStart: 0, nudged: 0, restarted: 0, backoff: 0 };
  let n = 0;
  const ops = ['say', 'say', 'say', 'steer', 'deliver', 'run', 'run', 'refuse', 'end', 'drop'] as const;
  const play = async (sequence: (typeof ops)[number][]) => {
    round = undefined;
    const id = f.tickets.dispatch(`q${n++}`, { title: 'q', goal: 'g', repo: f.repo, worker: 'fake', threadId: 'thr-main', nodeId: 'mac', completion: ['new_commit'] }).id;
    const pending = (kinds: string) => f.ledger.db.prepare(`SELECT * FROM effects WHERE status='pending' AND kind IN (${kinds}) AND json_extract(payload,'$.ticketId')=? ORDER BY rowid`).all(id) as ReturnType<typeof f.effects>;
    const done = (effect: string) => f.ledger.db.prepare("UPDATE effects SET status='done' WHERE id=?").run(effect);
    const turns = () => pending("'start_assignment','resume'");
    const settle = async () => { const a = present(f.tickets.latest(id)).id; await waitFor(() => f.runner.settling(a) === null); };
    let said = 0;
    const step = async (op: (typeof ops)[number]) => {
      const ticket = present(f.tickets.get(id));
      if (ticket.status === 'ended') return;
      if (op === 'say') { await step('steer'); await step('deliver'); }
      else if (op === 'steer') requestSteer(f.ledger, { ticketId: id, source: 'card', op: `${id}:${said}`, text: `补充${said++}` });
      else if (op === 'deliver') {
        const e = pending("'send_steer'")[0]; if (!e) return;
        const now = present(f.tickets.latest(id));
        // 首次开工起不来、正在退避：这一种另在下面单独记着。
        if (now.status === 'starting' && !f.tickets.session(now.session_id).external_id) seen.backoff++;
        const waiting = turns()[0] && f.tickets.latest(id);
        await f.runner.execute(e); done(e.id);
        if (waiting && waiting.status === 'queued') {
          seen.joined++;
          if (turns()[0]?.kind === 'start_assignment') seen.firstStart++;
          const rows = f.ledger.db.prepare("SELECT assignment_id FROM steers WHERE ticket_id=? AND status='recorded'").pluck().all(id);
          expect(rows.every((x) => x === waiting.id)).toBe(true);
        }
      } else if (op === 'run' || op === 'refuse') {
        const e = turns()[0]; if (!e) return;
        refuse = op === 'refuse'; round = undefined;
        // 首次开工就起不来时抛给 outbox：这条效果留着等退避。
        try { await f.runner.execute(e); done(e.id); } catch { seen.restarted++; } finally { refuse = false; }
      } else if (round) {
        const live = round; round = undefined;
        if (op === 'end') { live.end(); await settle(); if (turns().length) seen.nudged++; }
        else { live.fail(new Error('connection closed')); await settle(); }
      }
    };
    for (const op of sequence) {
      await step(op);
      expect(turns().length, op).toBeLessThanOrEqual(1);
      expect(f.ledger.db.prepare("SELECT COUNT(*) FROM assignments WHERE ticket_id=? AND status='queued'").pluck().get(id), op).toBeLessThanOrEqual(1);
      if (present(f.tickets.get(id)).status !== 'ended') expect(f.ledger.db.prepare("SELECT reason FROM steers WHERE ticket_id=? AND status='failed'").pluck().all(id), op).toEqual([]);
    }
  };
  return { play, seen, ops };
}

it('已排着一轮时补多少句都捎进那一轮，不多排、不判失败', async () => {
  const { play, seen, ops } = rig();
  await forAll((d) => [d.pick(['run', 'refuse', 'say'] as const), ...d.list(() => d.pick(ops), 2, 6)], (sequence) => play(sequence), { runs: 16, seed: 5 });
  expect(seen.joined).toBeGreaterThan(5);
  expect(seen.firstStart).toBeGreaterThan(2);
  expect(seen.restarted).toBeGreaterThan(2);
  expect(seen.backoff).toBeGreaterThan(0);
  expect(seen.nudged).toBeGreaterThan(0);
});

it('首次开工起不来、退避中补一句（起不来 → 补充 → 投递）也不判失败', async () => {
  await rig().play(['refuse', 'steer', 'deliver']);
});
