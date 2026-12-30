import { expect, it } from 'vitest';
import type { Turn } from '../../src/agent/run/turn.ts';
import type { Publisher } from '../../src/agent/run/publish.ts';
import { STOPPED_TEXT } from '../../src/agent/run/failures.ts';
import { yuanFixture } from '../agent-helpers.ts';
import { createGate } from '../fakes/fake-llm.ts';

it('每次开始等模型主人在渠道上都收到一条说明', async () => {
  let broken = true;
  const f = yuanFixture({ toolFactories: [() => { if (broken) throw new Error('装配工具出错'); return []; }] });
  f.say('帮我看看', 'telegram'); await f.yuan.settled();
  expect(f.sends().map((s) => s.op.startsWith('fail:'))).toEqual([true]);
  expect(f.ledger.db.prepare('SELECT COUNT(*) AS n FROM brain_waits').get()).toEqual({ n: 0 });
  broken = false;
  f.fake.plan.push({ status: 401 });
  f.say('还在吗', 'telegram'); await f.yuan.settled();
  expect(f.ledger.db.prepare('SELECT COUNT(*) AS n FROM brain_waits').get()).toEqual({ n: 1 });
  expect(f.sends()).toHaveLength(2);
});

it.fails('被停的每一轮的停了都落在同一对话后面的话之前', async () => {
  const gate = createGate();
  const f = yuanFixture({ voiceModel: async () => { await gate.wait; return STOPPED_TEXT; } });
  // 同一个专岗的两道各有一轮，一次停先后收掉两轮。
  const publisher = (f.yuan as unknown as { publisher: Publisher }).publisher;
  const turn = (id: string) => ({ id, conv: 'conv-x', threadId: 'thr-main', batch: [], consumed: new Set<string>(), files: [], scheduleName: null, episodeId: null }) as unknown as Turn;
  const asked = f.writer.user('先前的话'); f.ledger.recordUser(asked);
  publisher.sayStopped(turn('turn-lane'), [asked.event_id], 'web');
  publisher.sayStopped(turn('turn-main'), [asked.event_id], 'web');
  const next = f.writer.user('后来的话'); f.ledger.recordUser(next);
  publisher.publishReply({ turnId: 'turn-next', text: '后面的话', inboundIds: [next.event_id], threadId: 'thr-main', via: 'web', proactive: false, files: [], conv: 'conv-x' });
  const said = f.replies().map((r) => `${r.turn_id}:${r.text}`);
  gate.release(); await Promise.all(publisher.stopVoices);
  expect(said.slice(0, 2).sort()).toEqual([`turn-lane:${STOPPED_TEXT}`, `turn-main:${STOPPED_TEXT}`]);
});
