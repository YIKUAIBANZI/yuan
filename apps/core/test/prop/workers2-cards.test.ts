import { afterAll, beforeAll, expect, it } from 'vitest';
import { decideApproval } from '../../src/ledger/approval-decide.ts';
import { clearApprovalExecutors, registerApprovalExecutor } from '../../src/ledger/approval-executors.ts';
import { platform } from '../../src/platform/index.ts';
import { present } from '../helpers.ts';
import { product } from './kit.ts';
import { rig } from './workers2-rig.ts';

beforeAll(() => registerApprovalExecutor('push', async () => '推了'));
afterAll(() => clearApprovalExecutors());

const COMMANDS: Record<string, string> = { push: 'git push origin main', publish: 'npm publish' };

it('声明要审批的动作不管工人试没试，停下等主人时各有且只有一张卡，拒过不重出', async () => {
  // 只声明 publish 时只有撞上了才有卡，另两种组合没东西可查。
  const domain: (readonly [readonly string[], readonly string[]])[] = [...product([['push'], ['push', 'publish']], [[], ['push'], ['publish']]), [['publish'], ['publish']]];
  const seen = { untried: 0, tried: 0, deferred: 0, rejected: 0 };
  await Promise.all(domain.map(async ([needs, tries], i) => {
    const r = rig(); const again = 1 + (i % 2); const reject = i % 2 === 0;
    const ticket = r.dispatch('cards');
    r.ledger.db.prepare("UPDATE tickets SET mandate=json_set(mandate,'$.needs_approval',json(?)) WHERE id=?").run(JSON.stringify(needs), ticket.id);
    await r.run('start_assignment', ticket.id);
    const a = present(r.tickets.latest(ticket.id));
    // 要人批的请求会一直挂着等主人，不等它。
    for (const action of tries) void Promise.resolve(present(r.rounds.at(-1)).input.onPermission({ toolCall: { toolCallId: 't', name: 'Bash', kind: 'execute', rawInput: { command: COMMANDS[action] } } }, true));
    present(r.rounds.at(-1)).end(); await r.settled(ticket.id);
    const cards = () => (r.ledger.db.prepare("SELECT id,detail,status FROM approvals WHERE ticket_id=? AND id IN (SELECT ref_id FROM inbox_items WHERE kind='approval')").all(ticket.id) as { id: string; detail: string; status: string }[]);
    const actionOf = (detail: string) => { const x = JSON.parse(detail) as { action?: string }; return x.action ?? Object.keys(COMMANDS).find((k) => detail.includes(COMMANDS[k] as string)); };
    const count = () => Object.fromEntries(['push', 'publish'].map((k) => [k, cards().filter((c) => actionOf(c.detail) === k).length]));
    const status = () => r.tickets.get(ticket.id)?.status;
    // 工人撞出来的别的卡先处理掉（拒了，原单接着做完），声明的那张这时一定得在。
    const others = cards().filter((c) => c.status === 'pending' && actionOf(c.detail) !== 'push');
    let last = a.id;
    if (others.length) {
      expect(status()).toBe('waiting_user');
      for (const c of others) expect(decideApproval(r.ledger, c.id, 'reject', 'ses').ok).toBe(true);
      await r.drain(ticket.id); present(r.rounds.at(-1)).end(); await r.settled(ticket.id);
      last = present(r.tickets.latest(ticket.id)).id; seen.deferred++;
    }
    for (const k of ['push', 'publish'] as const) expect(count()[k]).toBeLessThanOrEqual(1);
    if (needs.includes('push')) { expect(status()).toBe('waiting_user'); expect(count().push).toBe(1); }
    if (status() === 'waiting_user') expect(cards().length).toBeGreaterThan(0);
    const before = count();
    for (let i = 0; i < again; i++) r.runner.report(last, '再报一次', '', `again-${i}`);
    expect(count()).toEqual(before);
    if (needs.includes('push')) { if (tries.includes('push')) seen.tried++; else seen.untried++; }
    if (reject && needs.includes('push')) {
      for (const c of cards().filter((x) => x.status === 'pending' && actionOf(x.detail) === 'push')) expect(decideApproval(r.ledger, c.id, 'reject', 'ses').ok).toBe(true);
      r.runner.report(last, '拒后再报', '', 'approval-reject:x');
      expect(count().push).toBe(1); seen.rejected++;
    }
  }));
  expect(domain).toHaveLength(7);
  expect(Math.min(seen.untried, seen.tried, seen.rejected)).toBeGreaterThan(0);
  // 没有沙盒的系统上工人都是放开档：撞上的当场拒掉记一笔，不出卡，没有「别的卡」要先处理。
  expect(seen.deferred > 0).toBe(platform.info.can.sandbox);
});
