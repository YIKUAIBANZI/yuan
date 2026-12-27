// M3 验收：定时。S1/S3 在定时器层用真账本和手拨的时钟；S1 后半、S2、S4 起真 core。
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AssistantMessage, MessagesResponse, SchedulesResponse, ScheduleView } from '@yuan/shared';
import { Ledger } from '../../src/ledger/db.ts';
import { newId } from '../../src/ledger/ids.ts';
import { startScheduler } from '../../src/scheduler/scheduler.ts';
import { testConfig } from '../../test/helpers.ts';
import { ok, startYuan, step, until, type AcceptCtx, type Scenario } from '../harness.ts';

const call = (name: string, args: Record<string, unknown>) => ({ text: '', toolCalls: [{ name, arguments: args }] });
const runs = (ledger: Ledger, id: string) => ledger.db.prepare('SELECT status,late_ms,due_at,note FROM schedule_runs WHERE schedule_id=? ORDER BY rowid').all(id) as { status: string; late_ms: number; due_at: string; note: string | null }[];

/** 真账本 + 假时钟 + 假 accept。元那头由场景手动报告一轮的结果。 */
async function rig(ctx: AcceptCtx, start: string, before: (ledger: Ledger) => void = () => undefined) {
  const dir = mkdtempSync(join(tmpdir(), 'accept-v1-sched-'));
  const ledger = new Ledger(dir);
  before(ledger);
  const clock = { ms: Date.parse(start) };
  const accepted: { id: string; scheduleName: string; text: string }[] = [];
  const starts: ((t: { turnId: string; source: 'schedule'; via: 'web'; inboundIds: string[] }) => void)[] = [];
  const ends: Parameters<Parameters<typeof startScheduler>[0]['yuan']['onTurnEnd']>[0][] = [];
  const scheduler = startScheduler({
    ledger, config: testConfig(dir, 'http://127.0.0.1:9'), hub: { publish: () => undefined }, now: () => clock.ms, tickMs: 20,
    accept: (input) => {
      const id = newId('in');
      ledger.db.prepare('INSERT INTO inbound (id,source,body,created_at,schedule_name) VALUES (?,?,?,?,?)').run(id, 'schedule', input.text, new Date(clock.ms).toISOString(), input.scheduleName);
      accepted.push({ id, scheduleName: input.scheduleName, text: input.text });
      return { event_id: id };
    },
    yuan: { onTurnStart: (cb) => { starts.push(cb); }, onTurnEnd: (cb) => { ends.push(cb); } },
  });
  ctx.defer(() => { scheduler.stop(); ledger.close(); });
  const turn = (inboundId: string, outcome: 'replied' | 'silent') => {
    const turnId = newId('turn');
    for (const cb of starts) cb({ turnId, source: 'schedule', via: 'web', inboundIds: [inboundId] });
    for (const cb of ends) cb({ turnId, source: 'schedule', via: 'web', outcome, scheduleName: null, inboundIds: [inboundId], text: outcome === 'replied' ? '好' : null });
  };
  return { ledger, clock, accepted, turn };
}

const S1: Scenario = { id: 'S1', async run(ctx) {
  const r = await rig(ctx, '2026-11-10T07:59:00+08:00');
  const stamp = (id: string, name: string, prompt: string, cron: string, next: string) => r.ledger.db.prepare("INSERT INTO schedules (id,name,kind,cron,prompt,enabled,next_at,created_at,updated_at) VALUES (?,?,'cron',?,?,1,?,'x','x')").run(id, name, cron, prompt, next);
  stamp('a', '喝水', '提醒 Banz 喝水', '0 8 * * *', '2026-11-10T00:00:00.000Z');
  stamp('b', '静音', '没事就别说话', '0 8 * * *', '2026-11-10T00:00:00.000Z');
  r.clock.ms = Date.parse('2026-11-10T08:00:05+08:00');
  await until('两条都交给元', () => r.accepted.length === 2);
  await step('accept 收到的就是提示词', () => {
    ok(r.accepted.some((a) => a.scheduleName === '喝水' && a.text === '提醒 Banz 喝水'), JSON.stringify(r.accepted));
  });
  const water = r.accepted.find((a) => a.scheduleName === '喝水') as { id: string };
  const quiet = r.accepted.find((a) => a.scheduleName === '静音') as { id: string };
  r.turn(water.id, 'replied'); r.turn(quiet.id, 'silent');
  await step('说了记 sent，没说话记 silent', () => {
    ok(runs(r.ledger, 'a')[0]?.status === 'sent', JSON.stringify(runs(r.ledger, 'a')));
    ok(runs(r.ledger, 'b')[0]?.status === 'silent', JSON.stringify(runs(r.ledger, 'b')));
  });

  const y = await startYuan(ctx);
  y.fake.plan.push(
    call('schedule', { action: 'create', name: '每两秒', cron: '*/2 * * * * *', prompt: '说一声：到点了' }),
    { text: '建好了' },
    { text: '到点了' },
  );
  await y.say('每两秒提醒我一次');
  const h = await until('元主动说话', async () => {
    const m = await y.get<MessagesResponse>('/api/messages');
    return m.messages.some((e): e is AssistantMessage => e.type === 'assistant_message' && e.proactive === true && e.text.includes('到点了')) ? m : undefined;
  });
  await step('到点那句是 proactive', () => ok(h.messages.length >= 3, `消息数 ${h.messages.length}`));
} };

const S2: Scenario = { id: 'S2', async run(ctx) {
  const y = await startYuan(ctx);
  const tomorrow = new Date(Date.now() + 8 * 3600_000 + 86_400_000).toISOString().slice(0, 10);
  y.fake.plan.push(call('schedule', { action: 'create', name: '交材料', at: `${tomorrow} 15:00`, prompt: '提醒 Banz 交材料' }), { text: '好，明天下午三点提醒你。' });
  await y.say('明天下午三点提醒我交材料');
  const list = await until('日程出现', async () => {
    const l = await y.get<SchedulesResponse>('/api/schedules');
    return l.schedules.some((s) => s.name === '交材料') ? l : undefined;
  });
  await step('一次性、明天 15:00（上海）', () => {
    const s = list.schedules.find((x) => x.name === '交材料') as ScheduleView;
    const want = new Date(`${tomorrow}T15:00:00+08:00`).toISOString();
    ok(s.kind === 'once' && s.at === want && s.next_at === want, JSON.stringify(s));
  });
} };

const S3: Scenario = { id: 'S3', async run(ctx) {
  const HOUR = 3600_000;
  const now = Date.parse('2026-11-10T20:00:00+08:00');
  const r = await rig(ctx, '2026-11-10T07:00:00+08:00', (ledger) => {
    const put = ledger.db.prepare("INSERT INTO schedules (id,name,kind,cron,at,prompt,enabled,next_at,created_at,updated_at) VALUES (?,?,?,?,?,?,1,?,'x','x')");
    // 每天整点 N 点的 cron，错过的时刻分别在 5 小时前和 7 小时前。
    put.run('five', '五小时前', 'cron', '0 15 * * *', null, 'p5', new Date(now - 5 * HOUR).toISOString());
    put.run('seven', '七小时前', 'cron', '0 13 * * *', null, 'p7', new Date(now - 7 * HOUR).toISOString());
    const at = new Date(Date.parse('2026-11-10T15:00:00+08:00')).toISOString();
    put.run('once', '交材料', 'once', null, at, '提醒 Banz 交材料', at);
  });
  r.clock.ms = now - 5 * HOUR - 0; // 先在原定时刻之后一点点，保证起点早于下面的错过时刻
  r.clock.ms = Date.parse('2026-11-10T17:10:00+08:00');
  await until('补跑完成', () => r.accepted.length >= 2 && runs(r.ledger, 'seven').length > 0);
  await step('错过 2 小时 10 分的一次性：跑，带晚到说明', () => {
    const suffix = r.ledger.db.prepare("SELECT reply_suffix FROM inbound WHERE schedule_name='交材料'").pluck().get();
    ok(suffix === '提醒：交材料。（晚了 2 小时 10 分，原定 15:00）', `reply_suffix 是 ${String(suffix)}`);
  });
} };

const S4: Scenario = { id: 'S4', async run(ctx) {
  const y = await startYuan(ctx);
  const find = async (name: string) => (await y.get<SchedulesResponse>('/api/schedules')).schedules.find((s) => s.name === name) as ScheduleView;
  const morning = await find('晨报');
  const patch = (body: unknown) => y.client(`/api/schedules/${morning.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  await step('关掉晨报', async () => {
    ok((await patch({ enabled: false })).ok, 'PATCH 失败');
    ok((await find('晨报')).enabled === false, '列表里还是开着');
  });
  await step('改提示词', async () => {
    ok((await patch({ prompt: '新的晨报提示词' })).ok, 'PATCH 失败');
    ok((await find('晨报')).prompt === '新的晨报提示词', '提示词没变');
  });
  y.fake.plan.push({ text: '晨报来了' });
  await step('现在跑一次', async () => {
    ok((await y.post(`/api/schedules/${morning.id}/run`, {})).status === 202, '不是 202');
    await until('run 出结果', async () => (await find('晨报')).runs.some((x) => x.status !== 'running'));
  });
} };

export default [S1, S2, S3, S4] satisfies Scenario[];
