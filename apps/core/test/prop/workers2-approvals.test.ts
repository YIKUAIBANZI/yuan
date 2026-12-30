import { afterAll, beforeAll, expect, it } from 'vitest';
import { decideApproval } from '../../src/ledger/approval-decide.ts';
import { ApprovalNotSent, clearApprovalExecutors, registerApprovalExecutor } from '../../src/ledger/approval-executors.ts';
import { addApproval, listInbox } from '../../src/ledger/inbox.ts';
import { EXTERNAL_TOOL_ACTION } from '../../src/workers/worker-tools.ts';
import { present } from '../helpers.ts';
import { forAll } from './kit.ts';
import { rig } from './workers2-rig.ts';

const OUTCOMES = ['ok', 'error', 'unsent-click', 'unsent-upload', 'interrupted', 'reject'] as const;
type Outcome = (typeof OUTCOMES)[number];
const planned = new Map<string, Outcome>();

beforeAll(() => registerApprovalExecutor(EXTERNAL_TOOL_ACTION, async ({ approval }) => {
  const outcome = planned.get(approval.id);
  if (outcome === 'error') throw new Error(`回执-${approval.id}`);
  if (outcome === 'unsent-click' || outcome === 'unsent-upload') throw new ApprovalNotSent(`回执-${approval.id}`);
  return `回执-${approval.id}`;
}));
afterAll(() => clearApprovalExecutors());

it('批、拒、成、败之后原单都拿到一次结果接着做；停在等主人时收件箱里一定有这张票的卡', async () => {
  const r = rig(); let n = 0;
  const seen: Record<string, number> = {};
  // 每一轮工人要几个外部动作、主人怎么定、代调结果如何。最后一轮什么都不要。
  await forAll((d) => d.list(() => d.list(() => d.pick(OUTCOMES), 1, 2), 1, 2), async (history) => {
    const ticket = r.dispatch(`h${n++}`); const prompts: string[] = []; const cards: { id: string; outcome: Outcome }[] = [];
    const status = () => r.tickets.get(ticket.id)?.status;
    const lawful = () => {
      const open = listInbox(r.ledger).filter((i) => i.context?.ticket_id === ticket.id);
      if (status() === 'waiting_user') { expect(open.length, `停在等主人却没有卡：${JSON.stringify(history)}`).toBeGreaterThan(0); seen.waiting = (seen.waiting ?? 0) + 1; }
    };
    await r.run('start_assignment', ticket.id);
    for (const wants of [...history, []]) {
      prompts.push(present(r.rounds.at(-1)).input.prompt);
      const a = present(r.tickets.latest(ticket.id));
      const asked = wants.map((outcome, i) => {
        const id = addApproval(r.ledger, ticket.id, 'worker_permission', { action: EXTERNAL_TOOL_ACTION, tool: `mail.send${i}`, assignment_id: a.id, text: '发一条', ...(outcome === 'unsent-upload' && { files: [] }) });
        planned.set(id, outcome); return { id, outcome };
      });
      r.rounds.at(-1)?.end(); await r.settled(ticket.id); lawful();
      if (!asked.length) break;
      for (const card of asked) {
        expect(status()).toBe('waiting_user');
        if (card.outcome === 'interrupted') r.ledger.db.prepare('UPDATE approvals SET exec_result=? WHERE id=?').run('{"ok":null}', card.id);
        expect(decideApproval(r.ledger, card.id, card.outcome === 'reject' ? 'reject' : 'approve', 'ses').ok).toBe(true);
        cards.push(card);
      }
      const before = r.rounds.length;
      await r.drain(ticket.id);
      // 结果到了：这张票离开等待，原会话上起了新的一轮。
      expect(r.rounds.length, JSON.stringify(history)).toBe(before + 1);
      expect(status()).toBe('running');
      if (asked.length > 1) seen.twice = (seen.twice ?? 0) + 1;
    }
    await r.drain(ticket.id); lawful();
    // 只有真没了结的（做没做成说不清）才把票留给主人；批了没发出去、工人也不再要的不算。
    const unresolved = cards.some((c) => c.outcome === 'error' || c.outcome === 'interrupted');
    expect(status(), JSON.stringify(history)).toBe(unresolved ? 'waiting_user' : 'ended');
    if (!unresolved && cards.some((c) => c.outcome === 'unsent-upload')) seen.redoUnused = (seen.redoUnused ?? 0) + 1;
    for (const { id, outcome } of cards) {
      seen[outcome] = (seen[outcome] ?? 0) + 1;
      if (outcome !== 'reject' && outcome !== 'interrupted') expect(prompts.filter((p) => p.includes(`回执-${id}`)), outcome).toHaveLength(1);
    }
    if (cards.some((c) => c.outcome === 'interrupted')) expect(prompts.join()).toContain('上次执行中断');
    if (status() === 'ended') seen.ended = (seen.ended ?? 0) + 1;
  }, { runs: 6, seed: 9 });
  for (const key of [...OUTCOMES, 'waiting', 'ended', 'twice', 'redoUnused']) expect(seen[key] ?? 0, key).toBeGreaterThan(0);
});
