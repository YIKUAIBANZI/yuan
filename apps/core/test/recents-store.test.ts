import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Ledger } from '../src/ledger/db.ts';
import { estimateTokens } from '../src/memory/inject.ts';
import { addRecent, askTarget, closeRecent, liveRecents, markAsked, recentsBlock, sweepRecents, updateRecent, type RecentSource } from '../src/recents/store.ts';

const TZ = 'Asia/Shanghai';
// 2026-12-02 周三 10:00（上海）
const NOW = new Date('2026-12-02T02:00:00.000Z');
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const sh = (s: string) => new Date(`${s.replace(' ', 'T')}:00+08:00`);

const opened: Ledger[] = [];
afterEach(() => { for (const l of opened.splice(0)) l.close(); });
function rig() {
  const ledger = new Ledger(mkdtempSync(join(tmpdir(), 'yuan-recents-')));
  opened.push(ledger);
  type Add = { text: string; topic?: string; date?: string; time?: string; until?: string; remindAt?: Date; keepDays?: number; source?: RecentSource; now?: Date };
  const add = (o: Add) => addRecent(ledger, { srcEventIds: [], timezone: TZ, now: NOW, ...o, source: o.source ?? 'owner' });
  const block = (now = NOW, ask?: string | null) => recentsBlock(ledger, TZ, now, ask === undefined ? undefined : { ask });
  const row = (id: string) => ledger.db.prepare('SELECT * FROM recents WHERE id=?').get(id) as Record<string, string | null>;
  return { ledger, add, block, row };
}

describe('浅记到期', () => {
  it('带日子的：最后一天之后第 3 天过完、第 4 天零点到期（上海）', () => {
    const { add } = rig();
    expect(add({ text: '看牙', date: '2026-12-05' }).expires_at).toBe(sh('2026-12-09 00:00').toISOString());
    expect(add({ text: '出差', date: '2026-12-05', until: '2026-12-07' }).expires_at).toBe(sh('2026-12-11 00:00').toISOString());
  });

  it('带日子的不受 keepDays 影响；没日子的近况默认 14 天、keepDays 可改', () => {
    const { add } = rig();
    expect(add({ text: '看牙', date: '2026-12-05', keepDays: 30 }).expires_at).toBe(sh('2026-12-09 00:00').toISOString());
    expect(add({ text: '最近很忙' }).expires_at).toBe(new Date(NOW.getTime() + 14 * DAY).toISOString());
    expect(add({ text: '一月去日本', keepDays: 45 }).expires_at).toBe(new Date(NOW.getTime() + 45 * DAY).toISOString());
  });

  it('sweep 只把到期的 live 变 expired，没到期的不动', () => {
    const { ledger, add, row } = rig();
    const soon = add({ text: '看牙', date: '2026-12-03' }); // 12-07 00:00 到期
    const later = add({ text: '交稿', date: '2026-12-20' });
    sweepRecents(ledger, sh('2026-12-06 12:00'));
    expect(row(soon.id)?.status).toBe('live');
    sweepRecents(ledger, sh('2026-12-07 00:00'));
    expect(row(soon.id)?.status).toBe('expired');
    expect(row(later.id)?.status).toBe('live');
  });

  it('块里不带已到期但还没 sweep 的；一条 live 都没有返回 null', () => {
    const { add, block } = rig();
    expect(block()).toBeNull();
    add({ text: '看牙', date: '2026-12-03' });
    expect(block(sh('2026-12-06 12:00'))).toContain('看牙');
    expect(block(sh('2026-12-07 00:30'))).toBeNull();
  });
});

describe('浅记修改', () => {
  it('update 只改 live 的，没有的返回 null', () => {
    const { ledger, add } = rig();
    const r = add({ text: '看牙', date: '2026-12-05' });
    closeRecent(ledger, r.id, 'done', NOW);
    expect(updateRecent(ledger, { id: r.id, text: '看牙改期', timezone: TZ, now: NOW })).toBeNull();
    expect(updateRecent(ledger, { id: 'rc-nope', text: 'x', timezone: TZ, now: NOW })).toBeNull();
  });

  it('近况被改一次，到期推到那时起 14 天', () => {
    const { ledger, add } = rig();
    const r = add({ text: '最近在找房子' });
    const later = new Date(NOW.getTime() + 5 * DAY);
    const u = updateRecent(ledger, { id: r.id, text: '最近在找房子，预算 5000', timezone: TZ, now: later });
    expect(u?.text).toBe('最近在找房子，预算 5000');
    expect(u?.expires_at).toBe(new Date(later.getTime() + 14 * DAY).toISOString());
  });

  it('改日子或钟点：清空问过，保留已响标记，到期按新日期重算；只改文字不清', () => {
    const { ledger, add, row } = rig();
    const r = add({ text: '看牙', date: '2026-12-05', time: '15:00' });
    markAsked(ledger, r.id, NOW);
    ledger.db.prepare('UPDATE recents SET reminded_at=? WHERE id=?').run(NOW.toISOString(), r.id);

    updateRecent(ledger, { id: r.id, text: '看牙（拔智齿）', timezone: TZ, now: NOW });
    expect(row(r.id)).toMatchObject({ asked_at: NOW.toISOString(), reminded_at: NOW.toISOString() });

    const moved = updateRecent(ledger, { id: r.id, date: '2026-12-10', timezone: TZ, now: NOW });
    expect(moved).toMatchObject({ on_date: '2026-12-10', asked_at: null, reminded_at: NOW.toISOString() });
    expect(moved?.expires_at).toBe(sh('2026-12-14 00:00').toISOString());

    markAsked(ledger, r.id, NOW);
    expect(updateRecent(ledger, { id: r.id, time: '16:00', timezone: TZ, now: NOW })?.asked_at).toBeNull();
    markAsked(ledger, r.id, NOW);
    expect(updateRecent(ledger, { id: r.id, until: '2026-12-11', timezone: TZ, now: NOW })?.asked_at).toBeNull();
  });

  it('传了新的 remindAt，提醒过的标记清空', () => {
    const { ledger, add, row } = rig();
    const r = add({ text: '看牙', date: '2026-12-05', time: '15:00', remindAt: sh('2026-12-05 14:00') });
    ledger.db.prepare('UPDATE recents SET reminded_at=? WHERE id=?').run(NOW.toISOString(), r.id);
    updateRecent(ledger, { id: r.id, remindAt: sh('2026-12-05 13:00'), timezone: TZ, now: NOW });
    expect(row(r.id)).toMatchObject({ remind_at: sh('2026-12-05 13:00').toISOString(), reminded_at: null });
  });

  it('来源事件追加进原有的并去重', () => {
    const { ledger } = rig();
    const r = addRecent(ledger, { text: '看牙', date: '2026-12-05', source: 'owner', srcEventIds: ['e1', 'e2'], timezone: TZ, now: NOW });
    expect(updateRecent(ledger, { id: r.id, text: '看牙 v2', srcEventIds: ['e2', 'e3'], timezone: TZ, now: NOW })?.src_event_ids).toEqual(['e1', 'e2', 'e3']);
  });

  it('markAsked、close 只对 live 的生效；close 之后不在 liveRecents 里', () => {
    const { ledger, add } = rig();
    const r = add({ text: '看牙', date: '2026-12-05' });
    expect(markAsked(ledger, r.id, NOW)).toBe(true);
    expect(markAsked(ledger, 'rc-nope', NOW)).toBe(false);
    expect(closeRecent(ledger, r.id, 'done', NOW)).toBe(true);
    expect(closeRecent(ledger, r.id, 'dropped', NOW)).toBe(false);
    expect(markAsked(ledger, r.id, NOW)).toBe(false);
    expect(liveRecents(ledger)).toEqual([]);
  });
});

describe('近期的事块', () => {
  it('标题行加数据块；没内容的段不出小标题', () => {
    const { add, block } = rig();
    add({ text: '最近在忙搬家' });
    const b = block() as string;
    expect(b.split('\n')[0]).toContain('近期的事');
    expect(b).toContain('近况');
    expect(b).not.toContain('刚过去的');
    expect(b).not.toContain('接下来的');
  });

  it('刚过去的：昨天的、今天过了 2 小时的带钟点的在这段，近的在前；问过的有标记', () => {
    const { ledger, add, block } = rig();
    const old = add({ text: '周一面试', date: '2026-11-30' });
    const yday = add({ text: '昨天聚餐', date: '2026-12-01' });
    const morning = add({ text: '早上体检', date: '2026-12-02', time: '07:00' });
    markAsked(ledger, yday.id, NOW);
    const b = block() as string;
    const [past, rest] = b.split('接下来的');
    expect(rest).toBeUndefined();
    expect(past).toContain('刚过去的');
    const order = [morning.id, yday.id, old.id].map((id) => (past as string).indexOf(id));
    expect(order.every((i) => i > 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b2) => a - b2));
    expect(b).toContain(`${yday.id} · 12-01 周二 · 昨天聚餐 · 问过了`);
    expect(b).toContain(`${morning.id} · 12-02 周三 07:00 · 早上体检`);
    expect(b).not.toMatch(/早上体检.*问过了/);
  });

  it('接下来的：今天没钟点、今天钟点没过 2 小时、跨天到今天的都在这段，按日期钟点升序', () => {
    const { add, block } = rig();
    const far = add({ text: '交稿', date: '2026-12-04', time: '18:00' });
    const noTime = add({ text: '今天要寄快递', date: '2026-12-02' });
    const recent = add({ text: '九点开会', date: '2026-12-02', time: '09:00' });
    const span = add({ text: '出差', date: '2026-12-01', until: '2026-12-02' });
    const early = add({ text: '明早看牙', date: '2026-12-03', time: '08:00' });
    const b = block() as string;
    expect(b).not.toContain('刚过去的');
    const next = b.slice(b.indexOf('接下来的'));
    for (const r of [far, noTime, recent, span, early]) expect(next).toContain(r.id);
    expect(next).toContain(`${span.id} · 12-01 周二 到 12-02 周三 · 出差`);
    const pos = (id: string) => next.indexOf(id);
    // 12-01 起的出差 < 12-02 今天没钟点（空串排前）< 12-02 09:00 < 12-03 < 12-04
    expect([span, noTime, recent, early, far].map((r) => pos(r.id))).toEqual([span, noTime, recent, early, far].map((r) => pos(r.id)).sort((a, b2) => a - b2));
  });

  it('提醒：有提醒且没提醒过的行尾写上海时间；提醒过的不写', () => {
    const { ledger, add, block } = rig();
    const a = add({ text: '看牙', date: '2026-12-03', time: '15:00', remindAt: sh('2026-12-03 14:30') });
    const b2 = add({ text: '开会', date: '2026-12-03', time: '16:00', remindAt: sh('2026-12-03 15:30') });
    ledger.db.prepare('UPDATE recents SET reminded_at=? WHERE id=?').run(NOW.toISOString(), b2.id);
    const b = block() as string;
    expect(b).toMatch(new RegExp(`${a.id} .*看牙 · 12-03 14:30 提醒`));
    expect(b).not.toContain('15:30 提醒');
  });

  it('离今天超过 7 天写「还有 N 天」，7 天以内不写', () => {
    const { add, block } = rig();
    add({ text: '近的', date: '2026-12-09' });
    add({ text: '远的', date: '2026-12-12' });
    const b = block() as string;
    expect(b).toMatch(/远的 · 还有 10 天/);
    expect(b).not.toMatch(/近的.*还有/);
  });

  it('近况：同 topic 并成一行，最多带最近 3 条加「另有 n 条」，位置按线里最新的那条', () => {
    const { add, block } = rig();
    const t = (h: number) => new Date(NOW.getTime() - h * HOUR);
    const a = add({ text: '投了 A 公司', topic: '找工作', now: t(10) });
    const b2 = add({ text: '二面 B 公司', topic: '找工作', now: t(9) });
    const c = add({ text: '拿到 C offer', topic: '找工作', now: t(8) });
    const d = add({ text: '犹豫去不去', topic: '找工作', now: t(7) });
    const lone = add({ text: '膝盖有点疼', now: t(5) });
    const e = add({ text: '周末爬山', topic: '运动', now: t(6) });
    const f = add({ text: '开始跑步', topic: '运动', now: t(1) });
    const lines = (block() as string).split('\n');
    const at = (s: string) => lines.findIndex((l) => l.includes(s));
    // 运动线最新（1h 前）排最前，其次找工作线（7h），再是单条（5h 早于 7h? 5h 比 7h 新）
    expect(lines.find((l) => l.startsWith('找工作：'))).toBe(`找工作：${d.id} 犹豫去不去 · ${c.id} 拿到 C offer · ${b2.id} 二面 B 公司 · 另有 1 条`);
    expect(lines.find((l) => l.startsWith('运动：'))).toBe(`运动：${f.id} 开始跑步 · ${e.id} 周末爬山`);
    expect(lines.join('\n')).not.toContain(a.id);
    expect(at('运动：')).toBeLessThan(at('膝盖有点疼'));
    expect(at('膝盖有点疼')).toBeLessThan(at('找工作：'));
    expect(lines[at('膝盖有点疼')]).toBe(`${lone.id} · 膝盖有点疼 · 12-02 提到`);
  });

  it('近况最多 20 行', () => {
    const { add, block } = rig();
    for (let i = 0; i < 25; i++) add({ text: `碎事${i}`, now: new Date(NOW.getTime() - i * 1000) });
    const b = block() as string;
    expect((b.match(/碎事/g) ?? []).length).toBe(20);
    expect(b).toContain('碎事0');
    expect(b).not.toContain('碎事24');
  });

  it('来源不是主人和元的，文字后面带来源标', () => {
    const { add, block } = rig();
    add({ text: '客户来电', source: 'calendar', date: '2026-12-03' });
    add({ text: '快递到了', source: 'mail', date: '2026-12-03' });
    add({ text: '新品发布', source: 'web', date: '2026-12-03' });
    add({ text: '自己记的', source: 'yuan', date: '2026-12-03' });
    add({ text: '他说的', source: 'owner', date: '2026-12-03' });
    const b = block() as string;
    expect(b).toContain('客户来电 · 日历');
    expect(b).toContain('快递到了 · 邮件');
    expect(b).toContain('新品发布 · 网上');
    expect(b).not.toMatch(/自己记的 · (日历|邮件|网上)/);
    expect(b).not.toMatch(/他说的 · (日历|邮件|网上)/);
  });

  it('超 1000 token：先从近况最后一行往上去，刚过去的和接下来的先留着', () => {
    const { add, block } = rig();
    const long = '很长的一段话'.repeat(30);
    const past = add({ text: '昨天的事', date: '2026-12-01' });
    const next = add({ text: '后天的事', date: '2026-12-04' });
    for (let i = 0; i < 20; i++) add({ text: `${long}${i}`, now: new Date(NOW.getTime() - i * 1000) });
    const b = block() as string;
    expect(estimateTokens(b)).toBeLessThanOrEqual(1000);
    expect(b).toContain(past.id);
    expect(b).toContain(next.id);
    expect(b).toContain(`${long}0`);
    expect(b).not.toContain(`${long}19`);
  });

  it('近况去完再去接下来的里最远的；刚过去的不去', () => {
    const { add, block } = rig();
    const long = '很长的一段话'.repeat(30);
    const past = add({ text: `昨天的事${long}`, date: '2026-12-01' });
    add({ text: '随手一句' });
    const ids = Array.from({ length: 12 }, (_, i) => add({ text: `${long}${i}`, date: `2026-12-${String(3 + i).padStart(2, '0')}` }));
    const b = block() as string;
    expect(estimateTokens(b)).toBeLessThanOrEqual(1000);
    expect(b).toContain(past.id);
    expect(b).not.toContain('随手一句');
    expect(b).toContain((ids[0] as { id: string }).id);
    expect(b).not.toContain((ids[11] as { id: string }).id);
  });

  it('日期显示 MM-DD 周X', () => {
    const { add, block } = rig();
    add({ text: '周日聚会', date: '2026-12-06' });
    expect(block()).toContain('12-06 周日');
  });
});

describe('过后问一句的提示', () => {
  const LINE = '顺口问一句上面「刚过去的」里';
  it('给了没问过的那件的 id：提示在数据块结束标记之后，行里有 id、没有条目文字', () => {
    const { add, block } = rig();
    const y = add({ text: '昨天聚餐', date: '2026-12-01' });
    const b = block(NOW, y.id) as string;
    const tail = b.slice(b.indexOf('</yuan_data>'));
    expect(tail).toContain(LINE);
    expect(tail).toContain(y.id);
    expect(tail).not.toContain('昨天聚餐');
    expect(b.endsWith('那件怎么样了，一句就够。')).toBe(true);
  });

  it('id 已问过、是「接下来的」、或不存在：没有提示', () => {
    const { ledger, add, block } = rig();
    const y = add({ text: '昨天聚餐', date: '2026-12-01' });
    const next = add({ text: '周五看牙', date: '2026-12-04' });
    markAsked(ledger, y.id, NOW);
    expect(block(NOW, y.id)).not.toContain(LINE);
    expect(block(NOW, next.id)).not.toContain(LINE);
    expect(block(NOW, 'nope-id')).not.toContain(LINE);
  });

  it('不传或传 null：没有提示', () => {
    const { add, block } = rig();
    add({ text: '昨天聚餐', date: '2026-12-01' });
    expect(block()).not.toContain(LINE);
    expect(block(NOW, null)).not.toContain(LINE);
  });

  it('加了提示整块仍不超过 1000 token', () => {
    const { add, block } = rig();
    const long = '很长的一段话'.repeat(30);
    const y = add({ text: '昨天的事', date: '2026-12-01' });
    for (let i = 0; i < 20; i++) add({ text: `${long}${i}`, now: new Date(NOW.getTime() - i * 1000) });
    const b = block(NOW, y.id) as string;
    expect(b).toContain(LINE);
    expect(estimateTokens(b)).toBeLessThanOrEqual(1000);
  });
});

describe('askTarget', () => {
  it('两件刚过去的都没问过：取更近的；近的问过了取另一件', () => {
    const { ledger, add } = rig();
    const old = add({ text: '上周聚餐', date: '2026-11-30' });
    const near = add({ text: '昨天看牙', date: '2026-12-01' });
    expect(askTarget(ledger, TZ, NOW)).toBe(near.id);
    markAsked(ledger, near.id, NOW);
    expect(askTarget(ledger, TZ, NOW)).toBe(old.id);
  });

  it('都问过或没有刚过去的：null', () => {
    const { ledger, add } = rig();
    expect(askTarget(ledger, TZ, NOW)).toBeNull();
    add({ text: '周五看牙', date: '2026-12-04' });
    add({ text: '最近很忙' });
    expect(askTarget(ledger, TZ, NOW)).toBeNull();
    const y = add({ text: '昨天聚餐', date: '2026-12-01' });
    markAsked(ledger, y.id, NOW);
    expect(askTarget(ledger, TZ, NOW)).toBeNull();
  });

  it('当天带钟点、过点超过 2 小时的也算；没到 2 小时不算', () => {
    const { ledger, add } = rig();
    const r = add({ text: '早上开会', date: '2026-12-02', time: '07:30' });
    expect(askTarget(ledger, TZ, NOW)).toBe(r.id);
    expect(askTarget(ledger, TZ, sh('2026-12-02 09:00'))).toBeNull();
  });
});
