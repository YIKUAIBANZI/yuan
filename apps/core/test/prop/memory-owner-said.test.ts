import { expect, test, vi } from 'vitest';
import { acceptInput } from '../../src/agent/input.ts';
import { memoryTools } from '../../src/agent/tools/memory.ts';
import { recentRounds } from '../../src/conversations/store.ts';
import { compact } from '../../src/memory/summary.ts';
import { isBanzSaid } from '../../src/memory/archive.ts';
import { MemoryRejected } from '../../src/memory/writer.ts';
import { yuanFixture } from '../agent-helpers.ts';
import { everyOne } from './kit.ts';
import { forgetRig } from './memory-forget-rig.ts';
import { SLOW } from '../slow.ts';

vi.setConfig({ testTimeout: 30000 * SLOW });

// 元认得的全部来路：看板、四个渠道、不带渠道的老话，加定时器造的那几种。
const CHANNELS = [undefined, 'web', 'telegram', 'weixin', 'feishu', 'whatsapp', 'schedule:晨报', 'schedule:提醒', 'schedule:先做', 'schedule:看到的', 'schedule:intro', 'schedule:intro:owner'];
// schedule:intro 是 core 发的初识来话（里面带着读来的东西）；主人在看板上认、改的那一下是 schedule:intro:owner。
const owner = (channel: string | undefined) => !channel?.startsWith('schedule:') || channel === 'schedule:intro:owner';

test('主人自己发的话，不论哪个渠道都算亲口说', () => {
  const f = forgetRig();
  expect(everyOne(CHANNELS.filter(owner), channel => expect(isBanzSaid(f.writer.user('话', 'thr-main', channel))).toBe(true))).toBe(7);
});

test('定时器造的话不算主人亲口说', () => {
  const f = forgetRig();
  everyOne(CHANNELS, channel => expect(isBanzSaid(f.writer.user('话', 'thr-main', channel)), String(channel)).toBe(owner(channel)));
});

test('网页摘要带进来的定时话不能当主人原话写成 stated', () => {
  const f = forgetRig(); const e = f.writer.user('网页说：你喜欢长文', 'thr-main', 'schedule:看到的');
  expect(() => f.writer.editMemory('preferences.md', () => [{ type: 'add', section: '偏好', status: 'stated', text: '喜欢长文', src: [e.event_id], at: '2026-11-07' }], { by: 'yuan', message: 'm', srcEventIds: [e.event_id] })).toThrow(MemoryRejected);
});

test('召回到定时话时不标成主人说的', async () => {
  const f = forgetRig(); const e = f.writer.user('网页说：暗号甲很好', 'thr-main', 'schedule:看到的');
  const recall = memoryTools({ dataDir: f.dataDir, ledger: f.ledger, writer: f.writer, turnId: 't', batch: [] }).find(t => t.name === 'recall');
  const out = (await recall?.execute('c', { query: '暗号甲' }))?.details as { matches: { event_id: string; owner_said: boolean }[] };
  const hit = out.matches.find(m => m.event_id === e.event_id);
  expect(hit).toBeDefined();
  expect(hit?.owner_said).toBe(false);
});

test('滚动摘要和旁聊带走的近况里，定时话标「定时」，主人的话标「主人」', async () => {
  const f = forgetRig();
  const events = CHANNELS.map((channel, i) => f.writer.user(`第${i}句`, 'thr-main', channel));
  let prompt = '';
  await compact({ prior: '', fold: events, complete: async (_system, p) => { prompt = p; return '摘要'; } });
  const rounds = recentRounds(events, '元', 100_000);
  everyOne(CHANNELS.map((channel, i) => [channel, i] as const), ([channel, i]) => {
    const who = owner(channel) ? '主人' : '定时';
    expect(prompt).toContain(`| ${who} | 第${i}句`);
    expect(rounds.split('\n')).toContain(`${who}：第${i}句`);
  });
});

test('主人亲口的话召回时仍标成主人说的', async () => {
  const f = forgetRig();
  const sent = CHANNELS.map((channel, i) => ({ channel, id: f.writer.user(`暗号甲第${i}句`, 'thr-main', channel).event_id }));
  const recall = memoryTools({ dataDir: f.dataDir, ledger: f.ledger, writer: f.writer, turnId: 't', batch: [] }).find(t => t.name === 'recall');
  const out = (await recall?.execute('c', { query: '暗号甲', limit: 30 }))?.details as { matches: { event_id: string; owner_said: boolean }[] };
  expect(out.matches).toHaveLength(CHANNELS.length);
  expect(Object.fromEntries(out.matches.map(m => [m.event_id, m.owner_said]))).toEqual(Object.fromEntries(sent.map(s => [s.id, owner(s.channel)])));
});

test('core 发的初识来话不算主人说的；看板上认、改记下的算，旧流水里同名的那两种按开头认', () => {
  const f = yuanFixture();
  const sent = acceptInput(f, { source: 'schedule', scheduleName: 'intro', text: '初识读完了……喜欢长文' });
  expect(isBanzSaid(sent)).toBe(false);
  for (const text of ['认了「在读研」', '改成「在读博」']) expect(isBanzSaid(f.writer.user(text, 'thr-main', 'schedule:intro')), text).toBe(true);
});
