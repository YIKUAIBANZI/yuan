import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { originTools } from '../src/agent/tools/origins.ts';
import type { ToolEnv } from '../src/agent/types.ts';
import { watchdogSchema } from '../src/config.ts';
import { Ledger } from '../src/ledger/db.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import { createSchedule, deleteSchedule, seedFactory } from '../src/scheduler/store.ts';
import { setSetting } from '../src/settings/store.ts';
import { present, testConfig } from './helpers.ts';

const TZ = 'Asia/Shanghai';
const NOW = new Date('2026-12-05T02:00:00Z');
const opened: Ledger[] = [];
afterEach(() => { for (const l of opened.splice(0)) l.close(); });

type Recent = { at: string; origin: string; said: string };
type Out = { recent: Recent[]; builtin: string[] };

function rig() {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-origins-'));
  const config = testConfig(dataDir, 'http://127.0.0.1:9');
  config.timezone = TZ;
  const ledger = new Ledger(dataDir);
  opened.push(ledger);
  const writer = new MemoryWriter({ dataDir, deviceId: config.agent.device_id, timezone: TZ });
  seedFactory(ledger, TZ, NOW);
  const { db } = ledger;
  const insert = db.prepare('INSERT INTO inbound (id,source,thread_id,ticket_id,body,created_at,schedule_name) VALUES (?,?,?,?,?,?,?)');
  let n = 0;
  /** 种一轮：一条来话 + 元的一句回话。 */
  const round = (id: string, source: string, o: { name?: string | null; ticket?: string | null; at?: string; text?: string; conv?: string | null } = {}) => {
    insert.run(id, source, 'thr-main', o.ticket ?? null, `${id} 的来话`, o.at ?? '2026-12-05T00:00:00Z', o.name ?? null);
    if (o.conv) db.prepare('UPDATE inbound SET conv=? WHERE id=?').run(o.conv, id);
    writer.assistant(o.text ?? `回话${++n}`, `t-${id}`, [id]);
  };
  const run = (id: string, scheduleId: string, inboundId: string) =>
    db.prepare("INSERT INTO schedule_runs (id,schedule_id,due_at,status,inbound_id) VALUES (?,?,?,'sent',?)").run(id, scheduleId, '2026-12-05T00:00:00Z', inboundId);
  const pulse = (kind: 'do' | 'watch', title: string | null, src: string | null, inboundId: string) =>
    db.prepare('INSERT INTO pulse_runs (at,kind,title,src_event_id,inbound_id) VALUES (?,?,?,?,?)').run('2026-12-05T02:00:00Z', kind, title, src, inboundId);
  const env = { dataDir, config } as unknown as ToolEnv;
  const factory = originTools({ ledger, watchdog: watchdogSchema.parse({}) });
  const call = async (): Promise<Out> => {
    const tool = present(factory(env)[0]);
    return (await tool.execute('x', {})).details as Out;
  };
  return { db, ledger, config, round, run, pulse, call, factory, env };
}

describe('list_origins', () => {
  it('主人说话起的那一轮不进 recent', async () => {
    const r = rig();
    r.round('in-chat', 'chat', { text: '好，记下了' });
    r.round('in-side', 'side', { text: '旁线的话' });
    expect((await r.call()).recent).toEqual([]);
  });

  it('出厂定时和主人建的定时分得清，删了之后只剩定时名', async () => {
    const r = rig();
    const mine = createSchedule(r.ledger, { name: '喝水', kind: 'cron', cron: '0 15 * * *', at: null, prompt: '提醒我喝水', next_at: null }, NOW);
    r.round('in-m', 'schedule', { name: '晨报', text: '早。' });
    r.run('run-1', 'sch-morning', 'in-m');
    r.round('in-w', 'schedule', { name: '喝水', text: '喝口水。' });
    r.run('run-2', mine.id, 'in-w');
    expect((await r.call()).recent.map((e) => [e.origin, e.said])).toEqual([
      ['你建的定时「喝水」', '喝口水。'],
      ['出厂定时「晨报」', '早。'],
    ]);
    deleteSchedule(r.ledger, mine.id, NOW);
    expect((await r.call()).recent[0]?.origin).toBe('定时「喝水」');
  });

  it('到点提醒起的轮', async () => {
    const r = rig();
    r.round('in-r', 'schedule', { name: '提醒' });
    expect((await r.call()).recent[0]?.origin).toBe('到点提醒：近期的事里带了提醒时刻的');
  });

  it('每小时一拍「先做」：带上他那句话的时刻，那句没了就不带，pulse 行也没了只剩一件事', async () => {
    const r = rig();
    r.round('in-said', 'chat', { at: '2026-12-05T01:10:00Z', text: '好' });
    r.round('in-p1', 'schedule', { name: '先做' });
    r.pulse('do', '起草周报', 'in-said', 'in-p1');
    r.round('in-p2', 'schedule', { name: '先做' });
    r.pulse('do', '起草周报', 'in-gone', 'in-p2');
    r.round('in-p3', 'schedule', { name: '先做' });
    expect((await r.call()).recent.map((e) => e.origin)).toEqual([
      '自己先做的一件事',
      '自己先做的「起草周报」',
      '自己先做的「起草周报」：你 12-05 09:10 说过要做',
    ]);
  });

  it('「看到的」起的轮', async () => {
    const r = rig();
    r.round('in-v', 'schedule', { name: '看到的' });
    r.pulse('watch', null, null, 'in-v');
    expect((await r.call()).recent[0]?.origin).toBe('看到的：你说过要看的消息，隔几小时查一次');
  });

  it('任务结果起的轮：走汇报批次，或来话上的 ticket_id', async () => {
    const r = rig();
    const ticket = r.db.prepare("INSERT INTO tickets (id,title,goal,status,mandate,created_at,updated_at) VALUES (?,?,?,'running','{}',?,?)");
    ticket.run('tk-1', '整理发票', 'g', '2026-12-05T00:00:00Z', '2026-12-05T00:00:00Z');
    ticket.run('tk-2', '改登录页', 'g', '2026-12-05T00:00:00Z', '2026-12-05T00:00:00Z');
    r.round('in-rep', 'report', { ticket: null });
    const fact = r.db.prepare("INSERT INTO report_facts (op_id,ticket_id,category,at) VALUES ('f1','tk-1','done',1)").run();
    r.db.prepare("INSERT INTO report_batches (op_id,inbound_id,thread_id,fact_ids,text) VALUES ('b1','in-rep','thr-main',?,'x')").run(JSON.stringify([Number(fact.lastInsertRowid)]));
    r.round('in-wk', 'worker', { ticket: 'tk-2' });
    expect((await r.call()).recent.map((e) => e.origin)).toEqual(['任务「改登录页」的结果', '任务「整理发票」的结果']);
  });

  it('先做派出去的任务的结果：说清是他哪天说过要做、元先做的那件', async () => {
    const r = rig();
    r.round('in-said', 'chat', { at: '2026-12-05T01:10:00Z' });
    r.round('in-p', 'schedule', { name: '先做' });
    r.pulse('do', '整理发票', 'in-said', 'in-p');
    r.db.prepare("INSERT INTO tickets (id,title,goal,status,mandate,created_at,updated_at) VALUES ('tk-do','整理发票','g','ended',?,?,?)").run(JSON.stringify({ src_event_ids: ['in-p', 'in-said'] }), '2026-12-05T02:00:00Z', '2026-12-05T02:00:00Z');
    r.round('in-wk', 'worker', { ticket: 'tk-do' });
    expect((await r.call()).recent[0]?.origin).toBe('你 12-05 09:10 说过要做，元先做的那件「整理发票」的结果');
  });

  it('recent 新的在前、最多 12 条；said 压成一行取前 60 字；at 是 MM-DD HH:mm', async () => {
    const r = rig();
    for (let i = 0; i < 14; i++) r.round(`in-${i}`, 'schedule', { name: '提醒', text: `第${i}句` });
    r.round('in-long', 'schedule', { name: '提醒', text: `头\n尾${'字'.repeat(80)}` });
    const { recent } = await r.call();
    expect(recent).toHaveLength(12);
    expect(recent[1]?.said).toBe('第13句');
    expect(recent.at(-1)?.said).toBe('第3句');
    expect(recent[0]?.said).toBe(`头 尾${'字'.repeat(57)}`);
    expect([...(recent[0]?.said ?? '')]).toHaveLength(60);
    expect(recent[0]?.at).toMatch(/^\d\d-\d\d \d\d:\d\d$/);
  });

  it('bot 的轮拿不到这个工具', () => {
    const r = rig();
    expect(r.factory({ ...r.env, bot: { conv: 'c1' } } as unknown as ToolEnv)).toEqual([]);
  });

  it('builtin：出厂定时各一句带几点和开关，每小时一拍随设置，其余几样都在', async () => {
    const r = rig();
    let { builtin } = await r.call();
    expect(builtin[0]).toBe('出厂定时「晨报」：每天 08:05 起一轮，有要说的才发给你。现在开着。');
    expect(builtin[1]).toBe('出厂定时「晚间收尾」：每天 22:30 起一轮，有要说的才发给你。现在开着。');
    expect(builtin.find((s) => s.startsWith('每小时一拍'))).toMatch(/现在开着。$/);
    for (const head of ['到点提醒', '推荐', '补记']) expect(builtin.some((s) => s.startsWith(head))).toBe(true);

    r.db.prepare("UPDATE schedules SET enabled=0 WHERE key='morning'").run();
    setSetting(r.ledger, 'pulse', false);
    ({ builtin } = await r.call());
    expect(builtin[0]).toBe('出厂定时「晨报」：每天 08:05 起一轮，有要说的才发给你。现在关着。');
    expect(builtin.find((s) => s.startsWith('每小时一拍'))).toMatch(/现在关着。$/);
  });
});
