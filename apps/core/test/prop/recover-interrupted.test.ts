import { expect, it } from 'vitest';
import { reconcile } from '../../src/agent/reconcile.ts';
import { openTurn, relayTurnId } from '../../src/agent/turns.ts';
import { insertBot } from '../../src/bots/store.ts';
import { yuanFixture } from '../agent-helpers.ts';
import { createGate } from '../fakes/fake-llm.ts';
import { waitFor } from '../helpers.ts';

const HOURS = 3_600_000;

it('刚说了不到一小时的话被打断后会自动重跑', async () => {
  let broken = true; let ago = 2 * HOURS;
  const f = yuanFixture({ now: () => new Date(Date.now() - ago), toolFactories: [() => { if (broken) throw new Error('装配工具出错'); return []; }] });
  f.say('两小时前那件'); await f.yuan.settled();
  broken = false; ago = 10_000;
  const gate = createGate();
  f.fake.plan.push({ gate, text: '来不及说完' });
  const fresh = f.say('刚说的这件');
  await waitFor(() => f.fake.requests.length === 1);
  await f.yuan.close(); gate.release();
  const again = f.open({ now: () => new Date() });
  expect(f.turns().map((t) => t.status)).toEqual(['running']);
  await again.recoverInterrupted();
  expect(f.ledger.db.prepare('SELECT processed FROM inbound WHERE id=?').get(fresh.event_id)).toEqual({ processed: 0 });
});

it('恢复上次遗留的轮时不盖掉同时到的新话的回答', async () => {
  const gate = createGate(); let voiced = 0;
  const f = yuanFixture({ voiceModel: async () => { voiced++; await gate.wait; return '刚才那句被打断了'; } });
  const old = f.writer.user('一小时多以前的话', 'thr-main', 'web'); f.ledger.recordUser(old);
  const turnId = `turn-${old.event_id}`;
  openTurn(f.ledger, { id: turnId, via: 'web', source: 'chat', at: new Date(Date.now() - 2 * HOURS).toISOString() });
  f.ledger.db.prepare('UPDATE inbound SET turn_id=? WHERE id=?').run(turnId, old.event_id);
  const recovered = f.yuan.recoverInterrupted();
  await waitFor(() => voiced === 1);
  const thinking = createGate();
  f.fake.plan.push({ gate: thinking, text: '新话的回答' });
  f.say('现在问的'); await waitFor(() => f.fake.requests.length === 1);
  gate.release(); await recovered;
  thinking.release(); await f.yuan.settled();
  expect(f.fake.requests).toHaveLength(1);
  expect(f.replies().map((r) => r.text)).toContain('新话的回答');
});

it('前一条还在等措辞时，后一条遗留的话被新来的话带着重开：由新开的那轮答，恢复不再插手', async () => {
  const gate = createGate(); let voiced = 0;
  const f = yuanFixture({ voiceModel: async () => { voiced++; await gate.wait; return '刚才那句被打断了'; } });
  const at = new Date(Date.now() - 2 * HOURS).toISOString();
  const bot = insertBot(f.ledger.db, { name: '记账', role: '记账', skills: [], at });
  // 一条在专岗那里，一条在主线：主线的这句还没轮到收拾。
  const [first, second] = [bot.conv, undefined].map((conv) => {
    const e = f.writer.user('一小时多以前的话', 'thr-main', 'web', conv); f.ledger.recordUser(e);
    openTurn(f.ledger, { id: `turn-${e.event_id}`, via: 'web', source: 'chat', at });
    f.ledger.db.prepare('UPDATE turns SET conv=? WHERE id=?').run(conv ?? null, `turn-${e.event_id}`);
    f.ledger.db.prepare('UPDATE inbound SET turn_id=?,conv=? WHERE id=?').run(`turn-${e.event_id}`, conv ?? null, e.event_id);
    return e;
  });
  const recovered = f.yuan.recoverInterrupted();
  await waitFor(() => voiced === 1);
  const thinking = createGate();
  f.fake.plan.push({ gate: thinking, text: '两句一起答了' });
  f.say('现在问的'); await waitFor(() => f.fake.requests.length === 1);
  gate.release(); await recovered;
  thinking.release(); await f.yuan.settled();
  expect(f.replies().map((r) => [r.turn_id, r.text])).toEqual([[`turn-${first?.event_id}`, '刚才那句被打断了'], [`turn-${second?.event_id}`, '两句一起答了']]);
});

// 专岗定时轮：主人上次从 Telegram 说过话，回复先落专岗对话，再署名发到主线。
async function crashedSchedule(both: boolean) {
  const f = yuanFixture();
  const bot = insertBot(f.ledger.db, { name: '记账', role: '记账', skills: [], at: new Date().toISOString() });
  f.fake.plan.push({ text: '好' });
  f.say('在吗', 'telegram'); await f.yuan.settled();
  const run = f.writer.user('对一下账', 'thr-main', 'schedule:对账'); f.ledger.recordUser(run);
  const turnId = `turn-${run.event_id}`;
  openTurn(f.ledger, { id: turnId, via: 'web', source: 'schedule', at: new Date().toISOString() });
  f.ledger.db.prepare('UPDATE turns SET conv=? WHERE id=?').run(bot.conv, turnId);
  f.ledger.db.prepare('UPDATE inbound SET turn_id=?,conv=? WHERE id=?').run(turnId, bot.conv, run.event_id);
  f.writer.assistant('账对完了', turnId, [run.event_id], 'thr-main', 'web', true, undefined, undefined, { conv: bot.conv });
  if (both) f.writer.assistant('记账：账对完了', relayTurnId(turnId), [run.event_id], 'thr-main', 'telegram', true, undefined, undefined, { bot: { id: bot.id, name: bot.name, conv: bot.conv } });
  reconcile(f.dataDir, f.config.agent.device_id, f.ledger);
  await f.yuan.recoverInterrupted();
  return f.sends().filter((s) => s.turn_id === turnId || s.op === `send:${turnId}`).map((s) => s.via);
}

it('主线那句已进流水时重启后发到渠道', async () => {
  expect(await crashedSchedule(true)).toEqual(['telegram']);
});

it('专岗定时结果崩在两次流水之间重启后仍发到渠道', async () => {
  expect(await crashedSchedule(false)).toEqual(['telegram']);
});
