import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { load } from 'js-yaml';
import { expect, it } from 'vitest';
import type { Ledger } from '../src/ledger/db.ts';
import { seedFactory } from '../src/scheduler/store.ts';
import { schedFixture } from './scheduler-helpers.ts';

const at = (s: string) => new Date(`${s}+08:00`).toISOString();
const insertCron = (ledger: Ledger, id: string, cron: string, nextAt: string) =>
  ledger.db.prepare("INSERT INTO schedules (id,name,kind,cron,prompt,enabled,next_at,created_at,updated_at) VALUES (?,?,'cron',?,?,1,?,'x','x')").run(id, `名-${id}`, cron, `提示-${id}`, nextAt);
const insertOnce = (ledger: Ledger, id: string, name: string, when: string) =>
  ledger.db.prepare("INSERT INTO schedules (id,name,kind,at,prompt,enabled,next_at,created_at,updated_at) VALUES (?,?,'once',?,?,1,?,'x','x')").run(id, name, when, `提醒 ${name}`, when);
const sched = (f: ReturnType<typeof schedFixture>, id: string) => f.ledger.db.prepare('SELECT * FROM schedules WHERE id=?').get(id) as { enabled: number; next_at: string | null };

it('出厂两条只种一次，不覆盖改过的提示词', () => {
  const f = schedFixture();
  const count = () => (f.ledger.db.prepare('SELECT count(*) n FROM schedules').get() as { n: number }).n;
  expect(count()).toBe(2);
  f.ledger.db.prepare("UPDATE schedules SET prompt='我改的' WHERE id='sch-morning'").run();
  seedFactory(f.ledger, 'Asia/Shanghai', new Date(f.clock.ms));
  expect(count()).toBe(2);
  expect((f.ledger.db.prepare("SELECT prompt FROM schedules WHERE id='sch-morning'").get() as { prompt: string }).prompt).toBe('我改的');
});

it('到点跑：accept 收到提示词，next_at 推到下一次，元报回复记 sent', () => {
  const f = schedFixture('2026-11-10T08:00:00+08:00');
  expect(f.accepted).toEqual([]);
  f.clock.ms = Date.parse('2026-11-10T08:05:00+08:00');
  f.tick();
  expect(f.accepted).toHaveLength(1);
  expect(f.accepted[0]).toMatchObject({ scheduleName: '晨报' });
  expect(f.accepted[0]?.text).toBe((f.ledger.db.prepare("SELECT prompt FROM schedules WHERE id='sch-morning'").get() as { prompt: string }).prompt);
  expect(sched(f, 'sch-morning').next_at).toBe(at('2026-11-11T08:05:00'));
  expect(f.runs('sch-morning')[0]).toMatchObject({ status: 'running', late_ms: 0, inbound_id: f.accepted[0]?.id });
  const turn = f.startTurn((f.accepted[0] as { id: string }).id);
  expect(f.runs('sch-morning')[0]?.turn_id).toBe(turn);
  f.endTurn((f.accepted[0] as { id: string }).id, 'replied', turn);
  expect(f.runs('sch-morning')[0]?.status).toBe('sent');
  expect(f.events.at(-1)).toMatchObject({ type: 'schedule.updated', data: { id: 'sch-morning' } });
});

it('NO_REPLY 记 silent，失败、停止、打断记 failed', () => {
  const f = schedFixture('2026-11-10T08:00:00+08:00', (l) => {
    insertCron(l, 'a', '0 9 * * *', at('2026-11-10T08:30:00'));
    insertCron(l, 'b', '0 9 * * *', at('2026-11-10T08:30:00'));
    insertCron(l, 'c', '0 9 * * *', at('2026-11-10T08:30:00'));
  });
  f.clock.ms = Date.parse('2026-11-10T08:30:00+08:00');
  f.tick();
  const [a, b, c] = ['a', 'b', 'c'].map((id) => f.runs(id)[0]);
  const byName = (id: string) => f.accepted.find((x) => x.text === `提示-${id}`)?.id as string;
  f.endTurn(byName('a'), 'silent', f.startTurn(byName('a')));
  f.endTurn(byName('b'), 'failed', f.startTurn(byName('b')));
  f.endTurn(byName('c'), 'interrupted', f.startTurn(byName('c')));
  expect([a, b, c].every((r) => r?.status === 'running')).toBe(true);
  expect(['a', 'b', 'c'].map((id) => f.runs(id)[0]?.status)).toEqual(['silent', 'failed', 'failed']);
  expect(f.runs('a')[0]?.late_ms).toBe(0);
});

it('现在跑一次：不推进 next_at，late_ms 为 0', () => {
  const f = schedFixture();
  const before = sched(f, 'sch-evening').next_at;
  f.clock.ms += 3600_000;
  f.scheduler.runNow('sch-evening');
  expect(f.accepted).toHaveLength(1);
  expect(sched(f, 'sch-evening').next_at).toBe(before);
  expect(f.runs('sch-evening')[0]).toMatchObject({ status: 'running', late_ms: 0 });
});

it('一次性提醒跑完关掉，next_at 清空；现在跑一次不关', () => {
  const f = schedFixture('2026-11-10T10:00:00+08:00', (l) => insertOnce(l, 'o1', '交材料', at('2026-11-10T11:00:00')));
  f.scheduler.runNow('o1');
  expect(sched(f, 'o1')).toMatchObject({ enabled: 1, next_at: at('2026-11-10T11:00:00') });
  f.clock.ms = Date.parse('2026-11-10T11:00:00+08:00');
  f.tick();
  expect(sched(f, 'o1')).toMatchObject({ enabled: 0, next_at: null });
  expect(f.runs('o1')).toHaveLength(2);
});

it('晚到的一次性提醒写 reply_suffix，准时的不写', () => {
  const f = schedFixture('2026-11-10T17:10:00+08:00', (l) => {
    insertOnce(l, 'late', '交材料', at('2026-11-10T15:00:00'));
    insertOnce(l, 'ontime', '喝水', at('2026-11-10T17:10:00'));
  });
  const suffix = (name: string) => (f.ledger.db.prepare('SELECT reply_suffix s FROM inbound WHERE schedule_name=?').get(name) as { s: string | null }).s;
  expect(suffix('交材料')).toBe('提醒：交材料。（晚了 2 小时 10 分，原定 15:00）');
  expect(suffix('喝水')).toBeNull();
});

it('启动补跑：5 小时内跑一次，更早的记 skipped 不跑；cron 晚跑不加说明', () => {
  const f = schedFixture('2026-11-10T13:00:00+08:00', (l) => {
    insertCron(l, 'five', '0 8 * * *', at('2026-11-10T08:00:00'));
    insertCron(l, 'seven', '0 6 * * *', at('2026-11-10T06:00:00'));
  });
  expect(f.runs('five')[0]).toMatchObject({ status: 'running', late_ms: 5 * 3600_000 });
  expect(f.runs('seven')[0]).toMatchObject({ status: 'skipped', due_at: at('2026-11-10T06:00:00') });
  expect(f.accepted.map((a) => a.text)).toEqual(['提示-five']);
  expect(sched(f, 'five').next_at).toBe(at('2026-11-11T08:00:00'));
  expect(sched(f, 'seven').next_at).toBe(at('2026-11-11T06:00:00'));
  expect((f.ledger.db.prepare('SELECT reply_suffix s FROM inbound').get() as { s: string | null }).s).toBeNull();
});

// 最早一版出厂提示词（git 83ad9a0^），yaml 块标量结尾带一个换行。
const OLD_MORNING = '晨报。先用工具看一眼再说话，不凭印象：\n1. 今天要紧的事：今天到点的提醒和定时任务，记忆里写了今天要做或今天截止的事。\n2. 任务：在跑的、等我确认的、等我批的。\n3. 昨晚到现在出的结果：结束了的任务，成了还是没成。\n结论先行，最要紧的那件放第一行。总共不超过六行，一行一件，不寒暄、不加标题。\n已经说过、没有变化的不重复。\n没有值得说的就只回 NO_REPLY。\n';
const OLD_EVENING = '晚间收尾。先用工具看一眼再说话，不凭印象：\n1. 今天做完了什么：结束的任务、当场办掉的事。只说结果。\n2. 还挂着什么：在跑的、等我确认的、等我批的、我提过但没做的。\n3. 明天要记得的：明天到点的提醒，今天说过明天要做的事。\n结论先行，一句话讲今天，再列挂着的和明天的。总共不超过六行，一行一件，不寒暄、不加标题。\n要我今晚处理的放最前面；能等到明天的就标明可以明天再说。\n没有值得说的就只回 NO_REPLY。\n';
const FACTORY_FILE = fileURLToPath(new URL('../../../config.example/soul/factory-schedules.yaml', import.meta.url));
const factory = () => Object.fromEntries((load(readFileSync(FACTORY_FILE, 'utf8')) as { schedules: { key: string; prompt: string }[] }).schedules.map((s) => [s.key, s.prompt]));
const seedOld = (ledger: Ledger, key: string, name: string, cron: string, prompt: string) =>
  ledger.db.prepare("INSERT INTO schedules (id,key,name,kind,cron,prompt,enabled,next_at,created_at,updated_at) VALUES (?,?,?,'cron',?,?,1,?,'t0','t0')").run(`sch-${key}`, key, name, cron, prompt, at('2026-11-11T08:05:00'));
const rowOf = (f: ReturnType<typeof schedFixture>, id: string) => f.ledger.db.prepare('SELECT * FROM schedules WHERE id=?').get(id) as { prompt: string; name: string; cron: string; enabled: number; next_at: string | null; updated_at: string };

it('旧出厂提示词没改过的，启动后换成现在出厂文件里的原文，其余字段不动', () => {
  const f = schedFixture('2026-11-10T08:00:00+08:00', (l) => {
    seedOld(l, 'morning', '晨报', '5 8 * * *', OLD_MORNING);
    seedOld(l, 'evening', '晚间收尾', '30 22 * * *', OLD_EVENING);
  });
  const now = factory();
  for (const [id, key, name, cron] of [['sch-morning', 'morning', '晨报', '5 8 * * *'], ['sch-evening', 'evening', '晚间收尾', '30 22 * * *']] as const) {
    expect(rowOf(f, id)).toMatchObject({ prompt: now[key], name, cron, enabled: 1, next_at: at('2026-11-11T08:05:00') });
    expect(rowOf(f, id).prompt).not.toBe(key === 'morning' ? OLD_MORNING : OLD_EVENING);
  }
});

it('主人改过的提示词（旧原文上改一个字）启动后原样不动', () => {
  const mine = OLD_EVENING.replace('今天', '今日');
  const f = schedFixture('2026-11-10T08:00:00+08:00', (l) => {
    seedOld(l, 'morning', '晨报', '5 8 * * *', OLD_MORNING);
    seedOld(l, 'evening', '晚间收尾', '30 22 * * *', mine);
  });
  expect(rowOf(f, 'sch-evening')).toMatchObject({ prompt: mine, updated_at: 't0' });
});

it('已经是最新原文的，启动后不变，updated_at 也不变', () => {
  const f = schedFixture('2026-11-10T08:00:00+08:00', (l) => seedOld(l, 'morning', '晨报', '5 8 * * *', factory().morning as string));
  expect(rowOf(f, 'sch-morning')).toMatchObject({ prompt: factory().morning, updated_at: 't0' });
});

it('老数据目录只有晨报、收尾：启动后不再多出「关注的事」，再启动还是两条', () => {
  const f = schedFixture('2026-11-10T08:00:00+08:00', (l) => {
    seedOld(l, 'morning', '晨报', '5 8 * * *', OLD_MORNING);
    seedOld(l, 'evening', '晚间收尾', '30 22 * * *', OLD_EVENING);
  });
  expect(rowOf(f, 'sch-watch')).toBeUndefined();
  seedFactory(f.ledger, 'Asia/Shanghai', new Date(f.clock.ms));
  expect((f.ledger.db.prepare('SELECT count(*) n FROM schedules').get() as { n: number }).n).toBe(2);
});

it('出厂文件：晨晚带行程，只跟进一件和 list_waits，没有关注的事', () => {
  const p = factory();
  expect(p.morning).toContain('今天的行程');
  expect(p.morning).toContain('可跟进的事');
  expect(p.morning).toContain('list_waits');
  expect(p.evening).toContain('明天的行程');
  expect(p.evening).toContain('可跟进的事');
  expect(p.watch).toBeUndefined();
});

// 退役的「关注的事」：git bd71a5e 里 key: watch 那条，yaml 块标量结尾带一个换行。
const OLD_WATCH = '关注的事。看一眼近期的事里我在关注、在做的那几件，用搜索和资讯工具查这一两天有没有和它直接有关的新消息（新发布、新适配、截止日期变了）。\n有就说一条，最多一条：是什么、和我哪件事有关、出处链接，问我要不要细看。\n只是沾边的、我多半已经知道的、对话里说过的，不说。\n近期的事里没有这类事，或者没查到，只回 NO_REPLY。\n';
const seedWatch = (l: Ledger, prompt = OLD_WATCH) => seedOld(l, 'watch', '关注的事', '0 15 * * *', prompt);

it('旧出厂的「关注的事」没改过：启动后关了、next_at 清空，行还在', () => {
  const f = schedFixture('2026-11-10T08:00:00+08:00', (l) => seedWatch(l));
  expect(rowOf(f, 'sch-watch')).toMatchObject({ prompt: OLD_WATCH, enabled: 0, next_at: null });
  expect((f.ledger.db.prepare('SELECT count(*) n FROM schedules').get() as { n: number }).n).toBe(3);
});

it('「关注的事」主人改过提示词：不动，还开着', () => {
  const mine = OLD_WATCH.replace('一条', '两条');
  const f = schedFixture('2026-11-10T08:00:00+08:00', (l) => seedWatch(l, mine));
  expect(rowOf(f, 'sch-watch')).toMatchObject({ prompt: mine, enabled: 1, next_at: at('2026-11-11T08:05:00'), updated_at: 't0' });
});

it('退役的「关注的事」主人自己重新打开后，再启动不会又被关掉', () => {
  const f = schedFixture('2026-11-10T08:00:00+08:00', (l) => seedWatch(l));
  expect(rowOf(f, 'sch-watch').enabled).toBe(0);
  f.ledger.db.prepare("UPDATE schedules SET enabled=1, next_at=? WHERE id='sch-watch'").run(at('2026-11-10T15:00:00'));
  seedFactory(f.ledger, 'Asia/Shanghai', new Date(f.clock.ms));
  expect(rowOf(f, 'sch-watch')).toMatchObject({ enabled: 1, next_at: at('2026-11-10T15:00:00') });
});
