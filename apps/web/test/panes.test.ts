import { describe, expect, it } from 'vitest';
import type { BotView, ChannelView, NotificationView, ScheduleRun, ScheduleView } from '@yuan/shared';
import { channelWord, groupCode, orderChannels } from '../src/channel-text.ts';
import { groupTasks } from '../src/ui-state.ts';
import { waitingOf } from '../src/waiting.ts';
import { cronText, dailyLine, groupByOwner, nextText, runTitle, subLine, timeLine } from '../src/schedule-text.ts';

// 上海时间 2026-11-10 20:00（周二）
const NOW = Date.parse('2026-11-10T20:00:00+08:00');
const TZ = 'Asia/Shanghai';
const at = (s: string) => new Date(Date.parse(`${s}+08:00`)).toISOString();

describe('下次时间的写法', () => {
  const cases: [string, string][] = [
    ['2026-11-10T20:00:30', '马上'],
    ['2026-11-10T19:00:00', '马上'],
    ['2026-11-10T20:42:00', '42 分钟后'],
    ['2026-11-10T22:30:00', '今晚 22:30'],
    ['2026-11-11T08:05:00', '明早 8:05'],
    ['2026-11-11T15:00:00', '明天 15:00'],
    ['2026-11-11T19:00:00', '明晚 19:00'],
    ['2026-11-16T09:00:00', '周一 9:00'],
    ['2026-12-01T09:00:00', '12月1日 9:00'],
    ['2027-01-02T09:00:00', '2027年1月2日 9:00'],
  ];
  for (const [when, text] of cases) it(`${when} → ${text}`, () => expect(nextText(at(when), NOW, TZ)).toBe(text));
  it('白天的今天', () => expect(nextText(at('2026-11-10T14:00:00'), Date.parse('2026-11-10T08:00:00+08:00'), TZ)).toBe('今天 14:00'));
});

const mk = (o: Partial<ScheduleView>): ScheduleView => ({ id: 'x', key: null, name: 'n', kind: 'cron', cron: '5 8 * * *', at: null, prompt: 'p', enabled: true, conv: null, created_at: '', updated_at: '', next_at: null, runs: [], ...o });

describe('cron 人话和详情时间行', () => {
  it('五种写法', () => {
    expect(cronText('5 8 * * *').text).toBe('每天 8:05');
    expect(cronText('0 9 * * 1').text).toBe('每周一 9:00');
    expect(cronText('0 9 * * 1-5').text).toBe('工作日 9:00');
    expect(cronText('0 9 1 * *').text).toBe('每月 1 日 9:00');
    expect(cronText('*/5 * * * *')).toEqual({ text: '*/5 * * * *', raw: true });
  });
  it('开着带下次，关着写关着，一次性写一次', () => {
    expect(timeLine(mk({ next_at: at('2026-11-11T08:05:00') }), NOW, TZ)).toEqual({ head: '每天 8:05', raw: false, tail: '下次明早 8:05' });
    expect(timeLine(mk({ enabled: false }), NOW, TZ).tail).toBe('已关闭');
    expect(timeLine(mk({ kind: 'once', cron: null, at: at('2026-11-11T15:00:00') }), NOW, TZ)).toEqual({ head: '11月11日 周三 15:00', raw: false, tail: '一次' });
  });
});

describe('定时页的行', () => {
  it('定时的第二行带下次时间，关着的只写关着；每日检查看过才带上次', () => {
    expect(subLine(mk({ id: 'a', next_at: at('2026-11-11T08:00:00') }), NOW, 'Asia/Shanghai')).toMatch(/· 下次 .*8:00/);
    expect(subLine(mk({ id: 'b', enabled: false }), NOW, 'Asia/Shanghai')).toBe('已关闭');
    expect(dailyLine({ enabled: true, last_at: null, runs: [] }, NOW, 'Asia/Shanghai')).toBe('每日检查');
    expect(dailyLine({ enabled: true, last_at: at('2026-11-10T10:02:00'), runs: [] }, NOW, 'Asia/Shanghai')).toMatch(/上次 .*10:02/);
  });
  it('bot 的定时全关着：那一行没有下次时间', () => {
    const g = groupByOwner([mk({ id: 'z', conv: 'b1', enabled: false })], [], [{ id: 'bot1', conv: 'b1' } as BotView]);
    expect(g.bots.map(r => [r.on, r.next])).toEqual([[[], null]]);
  });
});

describe('按是谁的分组', () => {
  const note = (id: string, when: string): NotificationView => ({ id, recent_id: null, name: id, at: at(when), state: '待触发', source_id: null });
  const bot = { id: 'bot1', name: '研究员', conv: 'b1' } as BotView;
  it('主人设的：提醒和开着的定时按下一次排在一起，关着的最后；主线上的一次性提醒不画两遍', () => {
    const g = groupByOwner([
      mk({ id: 'a', next_at: at('2026-11-12T08:00:00') }),
      mk({ id: 'c', name: '乙', enabled: false }),
      mk({ id: 'd', name: '甲', enabled: false }),
      mk({ id: 'e', kind: 'once', at: at('2026-11-13T10:00:00'), next_at: at('2026-11-13T10:00:00'), cron: null }),
      mk({ id: 'n1', kind: 'once', purpose: 'reminder', at: at('2026-11-12T10:00:00'), cron: null }),
    ], [note('n1', '2026-11-12T10:00:00')], []);
    expect(g.mine.map(r => 'note' in r ? `提醒 ${r.note.id}` : r.schedule.id)).toEqual(['a', '提醒 n1', 'e', 'd', 'c']);
    expect(g.yuan).toEqual([]);
  });
  it('出厂的归元，bot 的归到它那一行，只数开着的', () => {
    const g = groupByOwner([
      mk({ id: 'm', key: 'morning', next_at: at('2026-11-11T08:00:00') }),
      mk({ id: 'x', conv: 'b1', next_at: at('2026-11-14T08:00:00') }),
      mk({ id: 'y', conv: 'b1', next_at: at('2026-11-12T08:00:00') }),
      mk({ id: 'z', conv: 'b1', enabled: false }),
    ], [], [bot]);
    expect(g.mine).toEqual([]);
    expect(g.yuan.map(s => s.id)).toEqual(['m']);
    expect(g.bots.map(r => [r.bot.id, r.on.map(s => s.id), r.next])).toEqual([['bot1', ['y', 'x'], at('2026-11-12T08:00:00')]]);
  });
});

describe('最近 7 次圆点悬停文字', () => {
  const run = (o: Partial<ScheduleRun>): ScheduleRun => ({ id: 'r', schedule_id: 'x', due_at: at('2026-11-10T08:05:00'), started_at: null, ended_at: null, status: 'sent', late_ms: 0, turn_id: null, inbound_id: null, note: null, ...o });
  it('按期的不带晚', () => expect(runTitle(run({}), TZ)).toBe('11月10日 8:05 · 已发送'));
  it('晚不到 2 分钟不提', () => expect(runTitle(run({ late_ms: 90_000 }), TZ)).toBe('11月10日 8:05 · 已发送'));
  it('晚的写分钟和小时', () => {
    expect(runTitle(run({ status: 'skipped', late_ms: 42 * 60_000 }), TZ)).toBe('11月10日 8:05 · 跳过，晚 42 分钟');
    expect(runTitle(run({ status: 'failed', late_ms: 130 * 60_000 }), TZ)).toBe('11月10日 8:05 · 失败，晚 2 小时 10 分');
  });
});

describe('渠道', () => {
  const ch = (id: ChannelView['id'], state: ChannelView['state']): ChannelView => ({ id, label: id, state, owner: null });
  it('状态词、颜色、动作词', () => {
    expect(channelWord('connected')).toEqual({ status: '已连接', tone: 'ink', action: null });
    expect(channelWord('disconnected')).toEqual({ status: '连接已断开', tone: 'warn', action: '重新连接' });
    expect(channelWord('needs_scan').action).toBe('扫码');
    expect(channelWord('needs_binding').action).toBe('绑定');
    expect(channelWord('off')).toEqual({ status: '未配置', tone: 'no', action: '配置' });
    // 主人自己断开的：密钥还在，是「连接」不是「配置」。
    expect(channelWord('off', true)).toEqual({ status: '未连接', tone: 'no', action: '连接' });
  });
  it('按固定顺序排，core 没给的渠道不凭空补出来', () => {
    const rows = orderChannels([ch('weixin', 'connected'), ch('feishu', 'off')]);
    expect(rows.map(r => r.id)).toEqual(['feishu', 'weixin']);
  });
  it('要主人动手的渠道进任务页：断开、待扫码；连着的不进', () => {
    const { list } = waitingOf({ grouped: groupTasks([], []), taskConvs: [], skills: 0, channels: [ch('feishu', 'connected'), ch('telegram', 'disconnected'), ch('weixin', 'needs_scan')] }, []);
    expect(list.flatMap(e => e.kind === 'channel' ? [e.channel.id] : [])).toEqual(['telegram', 'weixin']);
  });
  it('绑定码 3+3', () => expect(groupCode('123456')).toEqual(['123', '456']));
});

describe('时刻按给的时区说', () => {
  const now = Date.parse('2026-11-10T12:00:00Z'); // 上海 20:00，纽约 7:00
  const next = '2026-11-11T13:00:00Z';
  it('同一时刻，上海和纽约说法不同', () => {
    expect([nextText(next, now, TZ), nextText(next, now, 'America/New_York')]).toEqual(['明晚 21:00', '明早 8:00']);
    const once = mk({ kind: 'once', cron: null, at: next });
    expect([timeLine(once, now, TZ).head, timeLine(once, now, 'America/New_York').head]).toEqual(['11月11日 周三 21:00', '11月11日 周三 8:00']);
    const daily = mk({ next_at: next });
    expect([timeLine(daily, now, TZ).tail, timeLine(daily, now, 'America/New_York').tail]).toEqual(['下次明晚 21:00', '下次明早 8:00']);
  });

  // [现在, 下次, 说法]：纽约 3 月 8 日只有 23 小时，11 月 1 日有 25 小时。
  const cases: [string, string, string][] = [
    ['2026-03-07T22:00:00-05:00', '2026-03-08T08:00:00-04:00', '明早 8:00'],
    ['2026-03-08T00:30:00-05:00', '2026-03-09T00:30:00-04:00', '明早 0:30'],
    ['2026-10-31T22:00:00-04:00', '2026-11-01T08:00:00-05:00', '明早 8:00'],
    ['2026-11-01T00:30:00-04:00', '2026-11-01T23:30:00-05:00', '今晚 23:30'],
  ];
  for (const [from, to, text] of cases) it(`纽约夏令时切换：${to} → ${text}`, () => expect(nextText(to, Date.parse(from), 'America/New_York')).toBe(text));
});
