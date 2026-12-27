import { describe, expect, it } from 'vitest';
import type { ActivitiesResponse, ActivityItem, ActivityState } from '@yuan/shared';
import { freshen, type ActivityPages } from '../src/activities.ts';
import { activityLine, byDay } from '../src/activity-list.tsx';

const item = (id: string, at: string, over: Partial<ActivityItem> = {}): ActivityItem =>
  ({ id, at, state: 'done', source: 'chat', title: id, result: '好了', rating: null, note: null, ...over });

describe('第二行', () => {
  it('做完、做过的只写结果', () => {
    expect(activityLine(item('a', '', { state: 'done', result: '39 张都归好了' }))).toBe('39 张都归好了');
    expect(activityLine(item('a', '', { state: 'replied', result: '七点起' }))).toBe('七点起');
  });
  it.each<[ActivityState, string]>([['failed', '未完成'], ['wait', '待处理'], ['stopped', '已停止'], ['silent', '无需提醒'], ['running', '进行中']])('%s 先写状态词', (state, word) => {
    expect(activityLine(item('a', '', { state, result: '磁盘满了' }))).toBe(`${word} · 磁盘满了`);
  });
  it('来源不是主人时带来源词，排在最前', () => {
    expect(activityLine(item('a', '', { source: 'schedule', state: 'failed', result: '磁盘满了' }))).toBe('定时 · 未完成 · 磁盘满了');
    expect(activityLine(item('a', '', { source: 'assign' }))).toBe('元交办 · 好了');
    expect(activityLine(item('a', '', { source: 'self' }))).toBe('自动继续 · 好了');
    expect(activityLine(item('a', '', { source: 'opener', state: 'failed', result: null }))).toBe('到岗 · 未完成');
  });
  it('没有结果时写状态词', () => {
    expect(activityLine(item('a', '', { state: 'done', result: null }))).toBe('已完成');
    expect(activityLine(item('a', '', { state: 'replied', result: null }))).toBe('已处理');
    expect(activityLine(item('a', '', { state: 'running', result: null }))).toBe('进行中');
  });
});

describe('按天分组', () => {
  // 上海 12-26 00:30，同一时刻纽约还是 12-25 上午。
  const now = Date.parse('2026-12-25T16:30:00Z');
  const items = [
    item('过了零点', '2026-12-25T16:10:00Z'),
    item('零点前', '2026-12-25T15:50:00Z'),
    item('前天', '2026-12-24T04:00:00Z'),
    item('去年', '2025-12-03T04:00:00Z'),
  ];
  const shape = (zone: string) => byDay(items, now, zone).map(([day, rows]) => [day, rows.map(r => r.id)]);
  it('今天、昨天、更早，组和行都是新的在上', () => {
    expect(shape('Asia/Shanghai')).toEqual([['今天', ['过了零点']], ['昨天', ['零点前']], ['12月24日', ['前天']], ['2025年12月3日', ['去年']]]);
  });
  it('跨零点按 core 的时区算', () => {
    expect(shape('America/New_York')).toEqual([['今天', ['过了零点', '零点前']], ['12月23日', ['前天']], ['2025年12月2日', ['去年']]]);
  });
});

describe('重新读取第一页', () => {
  const at = (hour: number) => `2026-12-25T${String(hour).padStart(2, '0')}:00:00Z`;
  const page = (items: ActivityItem[], next: string | null = 'p2', marked = 0): ActivitiesResponse => ({ items, next, marked });
  // 手上两页：a b c 是第一页，d e 是往下取来的。
  const old: ActivityPages = { items: [item('a', at(10)), item('b', at(9)), item('c', at(8)), item('d', at(7)), item('e', at(6))], next: 'p3', marked: 0, stuck: false };
  const ids = (p: ActivityPages) => p.items.map(i => i.id);

  it('新的插进来，更早的旧页和它的游标留着', () => {
    const got = freshen(old, page([item('new', at(11)), item('a', at(10)), item('b', at(9))], 'p2', 4));
    expect(ids(got)).toEqual(['new', 'a', 'b', 'c', 'd', 'e']);
    expect(got.next).toBe('p3');
    expect(got.marked).toBe(4);
  });
  it('同一件更新了：换成新的，不重复', () => {
    const got = freshen(old, page([item('d', at(12), { result: '接着做完了' }), item('a', at(10)), item('b', at(9), { state: 'failed' }), item('c', at(8))]));
    expect(ids(got)).toEqual(['d', 'a', 'b', 'c', 'e']);
    expect(got.items[0]).toMatchObject({ result: '接着做完了', at: at(12) });
    expect(got.items[2]?.state).toBe('failed');
  });
  it('第一页时间段里没了的去掉', () => {
    expect(ids(freshen(old, page([item('a', at(10)), item('c', at(8))])))).toEqual(['a', 'c', 'd', 'e']);
  });
  it('断太久接不上：从头取', () => {
    const got = freshen(old, page([item('z', at(20)), item('y', at(19))], 'q2'));
    expect(ids(got)).toEqual(['z', 'y']);
    expect(got.next).toBe('q2');
  });
  it('一页装得下全部时以它为准', () => {
    const got = freshen(old, page([item('a', at(10))], null));
    expect(ids(got)).toEqual(['a']);
    expect(got.next).toBeNull();
  });
  it('更早那页读失败的记号，重新读取后消掉', () => {
    expect(freshen({ ...old, stuck: true }, page([item('a', at(10)), item('b', at(9))])).stuck).toBe(false);
  });
});
