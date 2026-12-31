import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { Yuan } from '../src/agent/yuan.ts';
import { acceptInput } from '../src/agent/input.ts';
import { monthFullText, NO_CONNECTION, PERMANENT_FAILURES } from '../src/agent/run/failures.ts';
import { notifications, notify } from '../src/recents/notifications.ts';
import { startScheduler } from '../src/scheduler/scheduler.ts';
import { createSchedule } from '../src/scheduler/store.ts';
import { setSetting } from '../src/settings/store.ts';
import { yuanFixture } from './agent-helpers.ts';
import { createGate } from './fakes/fake-llm.ts';
import { waitFor } from './helpers.ts';

// 主人明说要的提醒：大脑说不出话也要响。
const stops: (() => void)[] = [];
afterEach(() => { for (const stop of stops.splice(0)) stop(); });

const DUE = new Date('2026-12-02T10:00:00+08:00');
const TEXT = '吃两粒维 C';
const SAID = `提醒：${TEXT}`;

function rig() {
  const clock = { ms: DUE.getTime() };
  const now = () => new Date(clock.ms);
  const f = yuanFixture({ now, ackJudge: null });
  const start = (y: Yuan = f.yuan) => {
    const s = startScheduler({ ledger: f.ledger, config: f.config, hub: { publish: () => {} }, yuan: y, now: () => clock.ms, tickMs: 3_600_000,
      accept: (i) => acceptInput({ writer: f.writer, ledger: f.ledger, yuan: y }, i) });
    stops.push(s.stop);
    return s;
  };
  const remind = () => notify(f.ledger, TEXT, DUE, now(), null, []);
  const history = () => notifications(f.ledger).map((n) => n.state);
  const runs = () => (f.ledger.db.prepare('SELECT status FROM schedule_runs').all() as { status: string }[]).map((r) => r.status);
  const said = () => f.replies().map((r) => r.text);
  const handled = () => f.ledger.db.prepare('SELECT source,processed FROM inbound ORDER BY rowid').all();
  const reasons = () => readdirSync(join(f.dataDir, 'logs')).flatMap((n) => readFileSync(join(f.dataDir, 'logs', n), 'utf8').split('\n'))
    .filter((l) => l.includes('"reminder_fallback"')).map((l) => (JSON.parse(l) as { message: string }).message);
  const fails = (n = 8) => { for (let i = 0; i < n; i++) f.fake.plan.push({ status: 401 }); };
  return { clock, f, start, remind, history, runs, said, handled, reasons, fails };
}

/** 一条 bot 对话，外加主人在 telegram 说过话：主动的话才有地方送。 */
function botConv({ f }: ReturnType<typeof rig>) {
  const { db } = f.ledger;
  db.prepare("INSERT INTO bots(id,name,role,status,created_at) VALUES('bot-1','记账','帮主人记账','live','2026-12-01T00:00:00Z')").run();
  db.prepare("INSERT INTO conversations(id,kind,title,position,created_at,bot_id) VALUES('cnv-bot','bot','记账',1,'2026-12-01T00:00:00Z','bot-1')").run();
  db.prepare("INSERT INTO inbound(id,source,via,body,created_at,processed) VALUES('old','chat','telegram','hi',?,1)").run(DUE.toISOString());
}

it('没配模型的全新实例：到点出原文，历史是已回复，没有失败提示，不再重试', async () => {
  const r = rig();
  r.f.config.models.router = null;
  r.remind();
  r.start(); await r.f.yuan.settled();
  // 过一阵：换大脑的重试、汇报的节拍、定时器再起一次，都不该再响。
  r.clock.ms += 600_000; r.f.yuan.retryWaiting(); r.start(); r.f.yuan.report(r.clock.ms); await r.f.yuan.settled();
  expect(r.said()).toEqual([SAID]);
  expect(r.history()).toEqual(['已回复']);
  expect(r.f.yuan.status).toBe('idle');
  expect(r.f.events.filter((e) => e.type === 'chat.done').map((e) => e.data.ok)).toEqual([true]);
  expect(r.f.sends()).toEqual([]);
  expect(r.f.ledger.pending()).toEqual([]);
});

it.each([
  ['401', Array(1).fill({ status: 401 }), PERMANENT_FAILURES[401]],
  ['402', Array(1).fill({ status: 402 }), PERMANENT_FAILURES[402]],
  ['连不上', Array(4).fill({ status: 503 }), NO_CONNECTION],
])('%s：发原文，日志记下真原因', async (_name, steps, why) => {
  const r = rig();
  r.remind(); r.f.fake.plan.push(...steps);
  r.start(); await r.f.yuan.settled();
  expect(r.said()).toEqual([SAID]);
  expect(r.history()).toEqual(['已回复']);
  expect(r.f.yuan.status).toBe('idle');
  expect(r.reasons()).toEqual([why]);
});

it('到了月上限：不问模型，发原文，日志记下是上限', async () => {
  const r = rig();
  setSetting(r.f.ledger, 'budget', { ticket_tokens: null, day_tokens: null, month_usd: 0 });
  r.remind();
  r.start(); await r.f.yuan.settled();
  expect(r.f.fake.requests).toEqual([]);
  expect(r.said()).toEqual([SAID]);
  expect(r.history()).toEqual(['已回复']);
  expect(r.reasons()).toEqual([monthFullText(0)]);
});

it('有一句聊天在等大脑：提醒照发，那句仍没处理完、失败提示还在', async () => {
  const r = rig();
  r.fails();
  r.f.say('帮我看看座位表'); await r.f.yuan.settled();
  r.remind(); r.start(); await r.f.yuan.settled();
  expect(r.said()).toEqual([SAID]);
  expect(r.handled()).toEqual([{ source: 'chat', processed: 0 }, { source: 'schedule', processed: 1 }]);
  expect(r.f.yuan.status).toBe('failed');
  expect(r.f.yuan.failureText).toBe(PERMANENT_FAILURES[401]);
});

it('提醒那一轮中途插进来的话没被当成已答，大脑好了照样回', async () => {
  const r = rig();
  const gate = createGate();
  r.remind(); r.f.fake.plan.push({ gate, text: '' });
  r.start();
  await waitFor(() => r.f.fake.requests.length === 1);
  r.f.say('顺便问下明天几号');
  r.fails(2); gate.release(); await r.f.yuan.settled();
  expect(r.said()).toEqual([SAID]);
  expect(r.handled()).toEqual([{ source: 'schedule', processed: 1 }, { source: 'chat', processed: 0 }]);
  r.f.fake.plan.length = 0; r.f.fake.plan.push({ text: '三号' });
  r.f.yuan.retryWaiting(); await r.f.yuan.settled();
  expect(r.said()).toEqual([SAID, '三号']);
});

it('周期提醒也兜底', async () => {
  const r = rig();
  const s = createSchedule(r.f.ledger, { name: '吃药', prompt: TEXT, kind: 'cron', cron: '0 10 * * *', at: null, next_at: DUE.toISOString() }, DUE);
  r.f.ledger.db.prepare("UPDATE schedules SET purpose='reminder' WHERE id=?").run(s.id);
  r.fails(1); r.start(); await r.f.yuan.settled();
  expect(r.said()).toEqual([SAID]);
  expect(r.runs()).toEqual(['sent']);
});

it('普通定时失败照旧记失败，不拿 prompt 顶上', async () => {
  const r = rig();
  createSchedule(r.f.ledger, { name: '晨报', prompt: '写晨报', kind: 'once', cron: null, at: DUE.toISOString(), next_at: DUE.toISOString() }, DUE);
  r.fails(1); r.start(); await r.f.yuan.settled();
  expect(r.said()).toEqual([]);
  expect(r.runs()).toEqual(['failed']);
});

it('主人停掉的提醒不兜底', async () => {
  const r = rig();
  r.remind(); r.f.fake.plan.push({ gate: createGate(), text: '没说完' });
  r.start();
  await waitFor(() => r.f.fake.requests.length === 1);
  await r.f.yuan.stop('web'); await r.f.yuan.settled();
  expect(r.said()).toEqual(['停了这一轮。']);
  expect(r.history()).toEqual(['失败']);
});

it.each([
  ['事项就是原文', TEXT, `提醒：${TEXT}。（晚了 10 分钟，原定 10:00）`],
  ['事项和原文不同', '吃药', `提醒：${TEXT}\n提醒：吃药。（晚了 10 分钟，原定 10:00）`],
])('晚到又没大脑（%s）', async (_name, name, expected) => {
  const r = rig();
  r.remind();
  r.f.ledger.db.prepare('UPDATE schedules SET name=?').run(name);
  r.clock.ms += 600_000;
  r.fails(1); r.start(); await r.f.yuan.settled();
  expect(r.said()).toEqual([expected]);
});

it('晚到但模型正常：回复后面照旧接晚了多久', async () => {
  const r = rig();
  r.remind();
  r.clock.ms += 600_000;
  r.f.fake.plan.push({ text: '该吃药啦' }); r.start(); await r.f.yuan.settled();
  expect(r.said()).toEqual([`该吃药啦\n提醒：${TEXT}。（晚了 10 分钟，原定 10:00）`]);
});

it('bot 对话里的提醒：原文落在那条对话，渠道另署名一条', async () => {
  const r = rig();
  botConv(r);
  r.remind();
  r.f.ledger.db.prepare("UPDATE schedules SET conv='cnv-bot'").run();
  r.fails(1); r.start(); await r.f.yuan.settled();
  expect(r.f.replies().map((m) => [m.conv, m.text])).toEqual([['cnv-bot', SAID], [undefined, `记账：${SAID}`]]);
  expect(r.f.sends().map((m) => [m.via, m.text])).toEqual([['telegram', `记账：${SAID}`]]);
  expect(r.f.yuan.convState('cnv-bot')).toBe('idle');
});

it('提醒那一轮断了超过 1 小时：重启时发原文并注明晚了多久，只发一次', async () => {
  const r = rig();
  r.remind(); r.f.fake.plan.push({ gate: createGate(), text: '没说完' });
  const first = r.start();
  await waitFor(() => r.f.fake.requests.length === 1);
  first.stop(); await r.f.yuan.close();
  r.clock.ms += 3 * 3600_000;
  for (let restart = 0; restart < 2; restart++) {
    const y = r.f.open();
    const s = r.start(y);
    await y.recoverInterrupted(); y.kick(); await y.settled();
    s.stop(); await y.close();
  }
  expect(r.said()).toEqual([`提醒：${TEXT}。（晚了 3 小时，原定 10:00）`]);
  expect(r.history()).toEqual(['已回复']);
  expect(r.f.fake.requests).toHaveLength(1);
  expect(r.f.ledger.pending()).toEqual([]);
});
