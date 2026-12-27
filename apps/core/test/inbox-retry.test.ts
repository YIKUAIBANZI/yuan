import { expect, it } from 'vitest';
import { inboxSentence } from '@yuan/shared';
import type { Effect } from '@yuan/shared';
import { fixture } from './m3-fixture.ts';
import { EffectDeferred, EffectDispatcher } from '../src/ledger/effects.ts';
import { listInbox } from '../src/ledger/inbox.ts';
import { requestSteer } from '../src/ledger/steers.ts';
import { inboxCard } from '../src/chat/view.ts';
import { present } from './helpers.ts';

type F = ReturnType<typeof fixture>;
/** 让某一种外部动作一直失败到次数用完，返回那张提醒卡；别的动作先压着。 */
async function exhaust(f: F, kind: string) {
  const dispatcher = new EffectDispatcher({ ledger: f.ledger, onFailed: f.runner.effectFailed, backoffMs: [0, 0, 0, 0],
    execute: async (e: Effect) => { if (e.kind === kind) throw new Error('boom'); throw new EffectDeferred('压着'); } });
  for (let i = 0; i < 12; i++) await dispatcher.runOnce();
  await dispatcher.close();
  return present(listInbox(f.ledger).find((i) => i.kind === 'alert'));
}
const effect = (f: F, kind: string) => present(f.effects().find((e) => e.kind === kind));

it('派活试完次数：卡上写是派活没成功；这单已经按没做成结束，不给重试', async () => {
  const f = fixture(); await f.auth();
  const card = await exhaust(f, 'start_assignment');
  expect(inboxSentence(card)).toBe('派活没成功，已尝试 5 次：boom');
  expect(card.retryable).toBeUndefined();
  expect(f.tickets.get(f.ticket.id)).toMatchObject({ status: 'ended', outcome: 'failed' });
  const res = await f.req(`/api/inbox/${card.id}/retry`, {});
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({ error: expect.any(String) });
});

it('停止请求发不出去：卡上能重试，连点两次只排一次，重试后工人真停下', async () => {
  const f = fixture(); await f.auth();
  f.tickets.cancel('cancel:t', f.ticket.id);
  const card = await exhaust(f, 'send_cancel');
  expect(inboxSentence(card)).toBe('给工人发停止请求没成功，已尝试 5 次：boom');
  expect(card.retryable).toBe(true);
  expect(inboxCard(card)?.keys.map((k) => k.label)).toEqual(['重试', '已处理']);
  expect((await f.req(`/api/inbox/${card.id}/retry`, {})).status).toBe(200);
  expect((await f.req(`/api/inbox/${card.id}/retry`, {})).status).toBe(409);
  expect(effect(f, 'send_cancel')).toMatchObject({ status: 'pending', attempts: 0 });
  expect(listInbox(f.ledger).map((i) => i.id)).not.toContain(card.id);
  await f.runner.execute(effect(f, 'send_cancel'));
  expect(f.latest().status).toBe('stopped');
});

it('补充转不过去：重试后那句补充重新交给工人；之后又补过话就不重发旧的', async () => {
  const f = fixture(); await f.auth();
  requestSteer(f.ledger, { ticketId: f.ticket.id, text: '顺便改标题', source: 'card', op: 'first' });
  const card = await exhaust(f, 'send_steer');
  expect(inboxSentence(card)).toBe('把补充转给工人没成功，已尝试 5 次：boom');
  const status = () => (f.ledger.db.prepare('SELECT text,status FROM steers ORDER BY rowid').all());
  expect(status()).toEqual([{ text: '顺便改标题', status: 'failed' }]);
  expect((await f.req(`/api/inbox/${card.id}/retry`, {})).status).toBe(200);
  expect(status()).toEqual([{ text: '顺便改标题', status: 'recorded' }]);
  expect(await f.runner.execute(effect(f, 'send_steer'))).toBe('补充等待新回合');

  const g = fixture(); await g.auth();
  requestSteer(g.ledger, { ticketId: g.ticket.id, text: '旧的', source: 'card', op: 'first' });
  const old = await exhaust(g, 'send_steer');
  requestSteer(g.ledger, { ticketId: g.ticket.id, text: '新的', source: 'card', op: 'second' });
  expect(listInbox(g.ledger).find((i) => i.id === old.id)?.retryable).toBeUndefined();
});

it('告警通知发不出去：不把正在干的这单记成失败', async () => {
  const f = fixture();
  f.tickets.effect('n:t', 'notify', { assignmentId: f.latest().id, ticketId: f.ticket.id, inboxId: 'none' });
  const card = await exhaust(f, 'notify');
  expect(inboxSentence(card)).toBe('发告警通知没成功，已尝试 5 次：boom');
  expect(f.latest().status).toBe('queued');
});

it('库里的旧卡照样显示', () => {
  const old = { id: 'i', kind: 'alert' as const, ref_id: 'e', body: '任务分发失败，已尝试 5 次：x', status: 'open' as const, created_at: '' };
  expect(inboxSentence(old)).toBe('派发失败：任务分发失败，已尝试 5 次：x');
});
