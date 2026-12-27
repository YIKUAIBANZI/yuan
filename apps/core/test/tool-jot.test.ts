import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { describeStep } from '../src/agent/steps.ts';
import { recentTools } from '../src/agent/tools/recents.ts';
import { Ledger } from '../src/ledger/db.ts';
import { liveRecent, liveRecents } from '../src/recents/store.ts';
import { present } from './helpers.ts';

const TZ = 'Asia/Shanghai';
// 2026-12-02 周三 10:00（上海）
const NOW = new Date('2026-12-02T02:00:00.000Z');

const opened: Ledger[] = [];
afterEach(() => { for (const l of opened.splice(0)) l.close(); });
function rig(src: string[] = ['evt-1']) {
  const ledger = new Ledger(mkdtempSync(join(tmpdir(), 'yuan-jot-')));
  opened.push(ledger);
  const state = { src };
  const tool = present(recentTools({ ledger, timezone: TZ, now: () => NOW, srcEventIds: () => state.src })[0]);
  const call = async (a: object) => (await tool.execute('t', a, undefined, undefined)).details as Record<string, unknown>;
  const text = (d: Record<string, unknown>) => d.text as string;
  const add = async (a: object = {}) => (await call({ op: 'add', text: '看牙', ...a })).id as string;
  return { ledger, call, text, add, state };
}
const count = (l: Ledger) => (l.db.prepare('SELECT COUNT(*) AS n FROM recents').get() as { n: number }).n;

describe('jot 添加', () => {
  it('add 成功回 ok 和 id，库里多一条', async () => {
    const { ledger, call } = rig();
    const d = await call({ op: 'add', text: '周五看牙', date: '2026-12-04', time: '15:00', topic: '健康', kind:'todo', notify_at: '2026-12-04 14:00' });
    expect(d).toMatchObject({ ok: true, id: expect.stringMatching(/^rc-/) });
    expect(liveRecent(ledger, d.id as string)).toMatchObject({ text: '周五看牙', on_date: '2026-12-04', at_time: '15:00', topic: '健康', kind:'todo', remind_at: null });
  });

  it('来源由代码填：这批有主人原话就是 owner 并记下事件号，模型传的 from 不起作用', async () => {
    const { ledger, call } = rig(['evt-1', 'evt-2']);
    const d = await call({ op: 'add', text: '看牙', from: 'web' });
    expect(liveRecent(ledger, d.id as string)).toMatchObject({ source: 'owner', src_event_ids: ['evt-1', 'evt-2'] });
  });

  it('这批没有主人原话（定时轮）：from 有就用 from，没有就是 yuan，来源事件为空', async () => {
    const { ledger, call, state } = rig();
    state.src = [];
    const a = await call({ op: 'add', text: '日历里有会', from: 'calendar' });
    const b = await call({ op: 'add', text: '自己看到的' });
    expect(liveRecent(ledger, a.id as string)).toMatchObject({ source: 'calendar', src_event_ids: [] });
    expect(liveRecent(ledger, b.id as string)).toMatchObject({ source: 'yuan', src_event_ids: [] });
  });

  it('模型传不了 source：多余字段被拒，不落库', async () => {
    const { ledger, call, text } = rig();
    expect(text(await call({ op: 'add', text: '看牙', source: 'owner' }))).toContain('参数不对');
    expect(count(ledger)).toBe(0);
  });

  it.each([
    ['有 time 没 date', { time: '15:00' }, '得有 date'],
    ['有 until 没 date', { until: '2026-12-06' }, '得有 date'],
    ['until 早于 date', { date: '2026-12-05', until: '2026-12-04' }, '不能早于'],
    ['date 是 2 月 31 号', { date: '2026-02-31' }, '参数不对'],
    ['remind_at 是 2 月 31 号', { date: '2026-12-05', remind_at: '2026-02-31 10:00' }, '参数不对'],
    ['remind_at 已经过去', { date: '2026-12-05', remind_at: '2026-12-02 09:00' }, '已经过了'],
    ['keep_days 61', { keep_days: 61 }, '参数不对'],
  ])('%s：回一句话，不落库', async (_n, extra, said) => {
    const { ledger, call, text } = rig();
    expect(text(await call({ op: 'add', text: '看牙', ...extra }))).toContain(said);
    expect(count(ledger)).toBe(0);
  });
});

describe('jot 修改', () => {
  it('update 只改给的字段；空字符串清掉那一项', async () => {
    const { ledger, call, add } = rig();
    const id = await add({ date: '2026-12-05', time: '15:00', topic: '健康' });
    expect(await call({ op: 'update', id, text: '看牙（拔智齿）' })).toMatchObject({ ok: true, id });
    expect(liveRecent(ledger, id)).toMatchObject({ text: '看牙（拔智齿）', on_date: '2026-12-05', at_time: '15:00', topic: '健康', remind_at: null });
    await call({ op: 'update', id, remind_at: '', topic: '' });
    expect(liveRecent(ledger, id)).toMatchObject({ remind_at: null, topic: null, on_date: '2026-12-05' });
  });

  it('改完后有 time 没 date 同样被拒，原来的不变', async () => {
    const { ledger, call, text, add } = rig();
    const id = await add({ date: '2026-12-05', time: '15:00' });
    expect(text(await call({ op: 'update', id, date: '' }))).toContain('得有 date');
    expect(liveRecent(ledger, id)).toMatchObject({ on_date: '2026-12-05', at_time: '15:00' });
    const plain = await add({ text: '近况' });
    expect(text(await call({ op: 'update', id: plain, time: '09:00' }))).toContain('得有 date');
  });

  it('update 改成已经过去的提醒被拒；id 不存在回「没有这条」', async () => {
    const { call, text, add } = rig();
    const id = await add({ date: '2026-12-05' });
    expect(text(await call({ op: 'update', id, remind_at: '2026-12-01 09:00' }))).toContain('已经过了');
    expect(text(await call({ op: 'update', id: 'rc-nope', text: 'x' }))).toContain('没有这条');
  });
});

describe('jot asked / close / list', () => {
  it('asked、close 成功回 ok；id 不存在或已关回「没有这条」', async () => {
    const { ledger, call, text, add } = rig();
    const id = await add({ date: '2026-12-01' });
    expect(await call({ op: 'asked', id })).toMatchObject({ ok: true });
    expect(await call({ op: 'close', id, how: 'done' })).toMatchObject({ ok: true });
    expect(liveRecents(ledger)).toEqual([]);
    expect(text(await call({ op: 'close', id, how: 'done' }))).toContain('没有这条');
    expect(text(await call({ op: 'asked', id }))).toContain('没有这条');
    expect(text(await call({ op: 'close', id: 'rc-nope', how: 'dropped' }))).toContain('没有这条');
  });

  it('list 回全部 live 条目，提醒按上海时间，已关的不在', async () => {
    const { call, add } = rig();
    const a = await add({ text: '周五看牙', date: '2026-12-04', time: '15:00', until: '2026-12-05', topic: '健康', kind:'todo', notify_at: '2026-12-04 14:00' });
    const b = await add({ text: '最近很忙' });
    const gone = await add({ text: '取消了' });
    await call({ op: 'close', id: gone, how: 'dropped' });
    await call({ op: 'asked', id: b });
    const { recents } = await call({ op: 'list' }) as { recents: Record<string, unknown>[] };
    expect(recents).toHaveLength(2);
    expect(recents.find((r) => r.id === a)).toMatchObject({ id: a, text: '周五看牙', topic: '健康', date: '2026-12-04', time: '15:00', until: '2026-12-05',
      remind_at: '2026-12-04 14:00', asked: false, source: 'owner' });
    expect(recents.find((r) => r.id === b)).toMatchObject({ topic: null, date: null, remind_at: null, asked: true });
  });
});

describe('随手记在看板上的步骤文字', () => {
  const lookups = { ticketTitle: () => undefined };
  const step = (a: object) => describeStep('jot', a, undefined, lookups);

  it('add 标题带 text 的前 24 个字；list 显示「看随手记的」', () => {
    const text = '一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十';
    expect(step({ op: 'add', text })).toMatchObject({ verb: '随手记', title: text.slice(0, 24) });
    expect(step({ op: 'list' })).toMatchObject({ verb: '看随手记的' });
  });

  it('asked、close、不带 text 的 update，标题里没有 rc- 编号', () => {
    for (const a of [{ op: 'asked', id: 'rc-1a2b3c4d' }, { op: 'close', id: 'rc-1a2b3c4d', how: 'done' }, { op: 'update', id: 'rc-1a2b3c4d', date: '2026-12-06' }])
      expect(step(a).title).not.toContain('rc-');
  });
});
