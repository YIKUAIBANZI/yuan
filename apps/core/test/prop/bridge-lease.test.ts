import { expect, it } from 'vitest';
import { reviewPair } from '../../src/agent-bridge/batch.ts';
import { bridgePath } from '../../src/agent-bridge/desk.ts';
import { openMailbox } from '../../src/agent-bridge/mailbox.ts';
import { endTurn, openTurn } from '../../src/agent/turns.ts';
import { yuanFixture } from '../agent-helpers.ts';
import { everyOne, product } from './kit.ts';

const OPS = ['认领甲', '认领乙', '进度', '完成', '过半', '过期'] as const;

it('任意四步之内一条信至多一个有效租约且至多一条终态更新', () => {
  let now = 1000; let n = 0; let doubleTried = 0; let finished = 0;
  const store = openMailbox(':memory:', () => now);
  const box = store.bind('muse');
  const tried = everyOne(product(OPS, OPS, OPS, OPS), (ops) => {
    const { message_id } = box.send({ channel: 'default', kind: 'message', text: 't', idempotency_key: `m${n++}` });
    // 模型：发出去过的租约和它到什么时候。
    const leases: { id: string; until: number; key: string }[] = [];
    let done = false; let step = 0;
    for (const op of ops) {
      step++;
      const live = leases.filter((l) => l.until > now);
      try {
        if (op === '认领甲' || op === '认领乙') {
          const got = box.claim({ message_id, idempotency_key: op, lease_sec: 10 });
          expect(done).toBe(false);
          if (live.length) expect(got.lease_id).toBe(live[0]?.id);
          else leases.push({ id: got.lease_id, until: got.lease_until as number, key: op });
        } else if (op === '过半') now += 5000;
        else if (op === '过期') now += 10_000;
        else {
          const lease = leases.at(-1);
          if (!lease) continue;
          const r = box.update({ message_id, lease_id: lease.id, idempotency_key: `${op}${op === '进度' ? step : ''}`, text: 'x', ...(op === '完成' && { status: 'done' as const }) });
          if (!r.duplicate) { expect(done).toBe(false); expect(lease.until).toBeGreaterThan(now); }
          if (op === '完成') { done = true; if (!r.duplicate) finished++; }
        }
      } catch (error) {
        if (!(error instanceof Error) || !['unavailable', 'lease_expired', 'key_conflict'].includes(error.message)) throw error;
        if (op.startsWith('认领') && live.length) doubleTried++;
      }
    }
    expect(box.inspect(message_id).updates.filter((u) => (u as { status: string }).status !== 'progress').length).toBe(done ? 1 : 0);
  });
  store.close();
  expect(tried).toBe(1296);
  expect(doubleTried).toBeGreaterThan(50);
  expect(finished).toBeGreaterThan(100);
});

it.fails('按返回的最大游标增量拉取不会漏掉可认领的信', () => {
  let now = 1000;
  const store = openMailbox(':memory:', () => now);
  const box = store.bind('muse');
  const { message_id } = box.send({ channel: 'default', kind: 'message', text: 't', idempotency_key: 'm' });
  const first = box.list({ channel: 'default' }).messages as { cursor: number }[];
  box.claim({ message_id, idempotency_key: 'c', lease_sec: 1 });
  now += 2000;
  const again = box.list({ channel: 'default', since_cursor: first.at(-1)?.cursor ?? 0 }).messages;
  const whole = box.list({ channel: 'default' }).messages;
  store.close();
  expect(whole).toHaveLength(1);
  expect(again).toHaveLength(1);
});

it.fails('每一对复核最后都会发布或明确作废', async () => {
  const f = yuanFixture();
  openTurn(f.ledger, { id: 'turn-one', via: 'web', source: 'chat', at: new Date().toISOString() });
  endTurn(f.ledger, 'turn-one', 'stopped', new Date().toISOString());
  const box = openMailbox(bridgePath(f.dataDir));
  const q = box.delivery;
  const answer = (p: 'dots' | 'muse') => {
    const item = q.active(p);
    if (!item) throw new Error('没有可答的');
    q.phase(item.message_id, 'queued', 'sent');
    q.finish(p, item.token, item.kind === 'probe' ? item.text : '答');
  };
  for (const p of ['dots', 'muse'] as const) { q.start({ provider: p, address: p === 'dots' ? 'bot@dotmail.com' : 'bot@muse.ai', automatic: true }); answer(p); }
  for (const p of ['dots', 'muse'] as const) { box.bind(p).propose('main', { key: p, text: '查', criteria: 'c', reason: 'r' }, 'turn-one'); answer(p); }
  let published = 0; let asked = 0;
  const deps = { timezone: 'Asia/Shanghai', ready: (scope: string, turn: string) => { asked++; return f.yuan.externalReady(scope, turn); }, publish: () => { published++; },
    search: async () => [], read: async () => '', model: async () => '{}' };
  for (let i = 0; i < 3; i++) await reviewPair(f.dataDir, deps);
  const verdicts = box.history().filter((h) => h.verdict !== null).length;
  const review = box.nextReview();
  box.close();
  expect(asked).toBe(3);
  expect({ settled: published > 0 || verdicts > 0 || review !== undefined }).toEqual({ settled: true });
});
