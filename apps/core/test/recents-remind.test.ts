import { expect, it } from 'vitest';
import { addRecent, closeRecent, liveRecents, recentsBlock, updateRecent } from '../src/recents/store.ts';
import { schedFixture } from './scheduler-helpers.ts';

const TZ = 'Asia/Shanghai';
const sh = (s: string) => new Date(`${s.replace(' ', 'T')}:00+08:00`);

// 2026-12-02 周三；背景里的晨报、收尾要到 12-03 才响，所以这一天里收到的来话都是提醒。
function rig() {
  const f = schedFixture('2026-12-02T10:00:00+08:00');
  const add = (o: { text?: string; time?: string; remindAt: string }) => addRecent(f.ledger, {
    text: o.text ?? '去看牙', date: '2026-12-02', time: o.time ?? '14:00', remindAt: sh(o.remindAt), source: 'owner', srcEventIds: [], timezone: TZ, now: sh('2026-12-02 10:00'),
  });
  const at = (s: string) => { f.clock.ms = sh(s).getTime(); f.tick(); };
  const reminders = () => f.accepted.filter((a) => a.scheduleName === '提醒');
  const row = (id: string) => f.ledger.db.prepare('SELECT reminded_at FROM recents WHERE id=?').get(id) as { reminded_at: string | null };
  return { f, add, at, reminders, row };
}

it('提醒时刻到了：收一条定时来话，名字「提醒」，带那一行，包在数据块里，写明只查不替他办', () => {
  const { add, at, reminders } = rig();
  add({ remindAt: '2026-12-02 13:30' });
  at('2026-12-02 13:30');
  expect(reminders()).toHaveLength(1);
  const text = reminders()[0]?.text as string;
  expect(text).toContain('<yuan_data kind="recent">');
  expect(text).toContain('12-02 周三 14:00 · 去看牙');
  expect(text).toContain('只查，不替他办');
  expect(text).toContain('NO_REPLY');
  expect(text).toContain('查到了再提');
  expect(text).toContain('不提天气、路况、路上要多久');
});

it('同一条再过几拍不再收第二条', () => {
  const { add, at, reminders } = rig();
  add({ remindAt: '2026-12-02 13:30' });
  at('2026-12-02 13:30');
  at('2026-12-02 13:31');
  at('2026-12-02 13:45');
  expect(reminders()).toHaveLength(1);
});

it('晚了 91 分钟：不收来话，标成提醒过，还是 live，之后也不起', () => {
  const { f, add, at, reminders, row } = rig();
  const r = add({ remindAt: '2026-12-02 13:30' });
  at('2026-12-02 15:01');
  expect(reminders()).toHaveLength(0);
  expect(row(r.id).reminded_at).not.toBeNull();
  expect(liveRecents(f.ledger).map((x) => x.id)).toContain(r.id);
  at('2026-12-02 15:02');
  expect(reminders()).toHaveLength(0);
});

it('晚 90 分钟整还照收', () => {
  const { add, at, reminders } = rig();
  add({ remindAt: '2026-12-02 13:30' });
  at('2026-12-02 15:00');
  expect(reminders()).toHaveLength(1);
});

it('提醒时刻没到的不动', () => {
  const { add, at, reminders, row } = rig();
  const r = add({ remindAt: '2026-12-02 13:30' });
  at('2026-12-02 13:29');
  expect(reminders()).toHaveLength(0);
  expect(row(r.id).reminded_at).toBeNull();
});

it('已经 close 的不提醒', () => {
  const { f, add, at, reminders } = rig();
  const r = add({ remindAt: '2026-12-02 13:30' });
  closeRecent(f.ledger, r.id, 'done', sh('2026-12-02 11:00'));
  at('2026-12-02 13:30');
  expect(reminders()).toHaveLength(0);
});

it('改期后新的提醒时刻到了再提醒一次', () => {
  const { f, add, at, reminders } = rig();
  const r = add({ remindAt: '2026-12-02 13:30' });
  at('2026-12-02 13:30');
  expect(reminders()).toHaveLength(1);
  updateRecent(f.ledger, { id: r.id, time: '17:00', remindAt: sh('2026-12-02 16:30'), timezone: TZ, now: sh('2026-12-02 13:40') });
  at('2026-12-02 16:00');
  expect(reminders()).toHaveLength(1);
  at('2026-12-02 16:30');
  expect(reminders()).toHaveLength(2);
  expect(reminders()[1]?.text).toContain('17:00 · 去看牙');
});

it('提醒发出后，背景里那一行不再写「提醒」', () => {
  const { f, add, at } = rig();
  add({ remindAt: '2026-12-02 13:30' });
  expect(recentsBlock(f.ledger, TZ, sh('2026-12-02 13:00'))).toContain('12-02 13:30 提醒');
  at('2026-12-02 13:30');
  const block = recentsBlock(f.ledger, TZ, sh('2026-12-02 13:31')) as string;
  expect(block).toContain('去看牙');
  expect(block).not.toContain('13:30 提醒');
});

it('提醒这类来话没有定时运行记录，一轮开始、结束照常过', () => {
  const { f, add, at, reminders } = rig();
  add({ remindAt: '2026-12-02 13:30' });
  at('2026-12-02 13:30');
  const id = (reminders()[0] as { id: string }).id;
  expect(() => { const t = f.startTurn(id); f.endTurn(id, 'replied', t); }).not.toThrow();
  expect(f.ledger.db.prepare('SELECT count(*) n FROM schedule_runs').get()).toEqual({ n: 0 });
});
