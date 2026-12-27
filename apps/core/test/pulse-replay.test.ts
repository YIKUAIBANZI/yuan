import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { dispatchNotice, heldNotice } from '../src/pulse/decisions.ts';
import { replay, replayHours, type ReplayRun } from '../src/pulse/replay.ts';

// 只保留授权副本的时序、kind/outcome 和回执存在性；内容及身份换成合成数据。
const week = JSON.parse(readFileSync(new URL('./fixtures/pulse-week.json', import.meta.url), 'utf8')) as ReplayRun[];
const TZ = 'Asia/Shanghai';

describe('固定七天候选回放（中档）', () => {
  it('84 行、168 个小时；保留旧 2 次，新增八次都有成功回执', () => {
    expect(week).toHaveLength(84);
    const out = replay(week, TZ);
    expect(out.filter((r) => r.oldSent).map((r) => r.id)).toEqual([26, 75]);
    expect(out.filter((r) => r.newSent)).toHaveLength(10);
    expect(out.filter((r) => r.newSent && !r.oldSent).map((r) => r.id)).toEqual([3, 37, 44, 53, 54, 65, 66, 86]);
    expect(out.every((r) => r.used <= 3)).toBe(true);
    expect(out.find((r) => r.id === 86)?.message).toContain('worker-b 续做');
    const hours = replayHours(week, new Date('2026-12-06T00:00:00+08:00'), 7, TZ);
    expect(hours).toHaveLength(168);
    expect(hours.flatMap((h) => h.ids)).toEqual(week.map((r) => r.id));
    expect(hours.filter((h) => h.reason === 'night')).toHaveLength(56);
    expect(hours.filter((h) => h.reason === 'daily_cap')).toHaveLength(21);
    expect(hours.filter((h) => h.reason === 'unknown')).toHaveLength(7);
  });

  it('无候选、无动作、重复推荐及未核实排名不造出声内容', () => {
    const out = replay(week, TZ);
    for (const id of [7, 10, 11, 27, 29, 40, 55, 68, 76, 79, 81, 84]) {
      expect(out.find((r) => r.id === id)).toMatchObject({ newSent: false, message: '' });
    }
    for (const r of out.filter((r) => r.message)) {
      expect(week.find((p) => p.id === r.id)?.facts.length).toBeGreaterThan(0);
      expect(r.message).not.toMatch(/已完成|已核实|第一名/);
    }
  });

  it('第三件可交代；第四件即使有回执也被日上限挡住，次日归零', () => {
    const fact = { ticketId: 'fourth', title: '第四件', goal: '整理材料', worker: 'fake', continued: false };
    const rows: ReplayRun[] = [8, 9, 10, 11].map((hour, i) => ({ id: i, at: `2026-12-02T${hour.toString().padStart(2, '0')}:00:00+08:00`, kind: 'do', outcome: 'silent', facts: [{ ...fact, ticketId: `receipt-${i}` }], finishedAt: null }));
    rows.push({ ...rows[3] as ReplayRun, id: 4, at: '2026-12-03T08:00:00+08:00', facts: [fact] });
    expect(replay(rows, TZ).map((r) => [r.newSent, r.used])).toEqual([[true, 1], [true, 2], [true, 3], [false, 3], [true, 1]]);
  });

  it('夜间交代静默，白天开始夜间收尾也静默；手动例外不变', () => {
    expect(heldNotice([{ at: '2026-12-02T23:00:00+08:00', manual: 0 }], new Date('2026-12-02T23:01:00+08:00'), TZ)).toBe(true);
    expect(heldNotice([{ at: '2026-12-02T22:59:00+08:00', manual: 0 }], new Date('2026-12-02T23:01:00+08:00'), TZ)).toBe(true);
    expect(heldNotice([{ at: '2026-12-03T02:00:00+08:00', manual: 1 }], new Date('2026-12-03T02:01:00+08:00'), TZ)).toBe(false);
  });

  it('同一回执重复或已告知不重说，新恢复回执可以说', () => {
    const f = { ticketId: 'new', title: '恢复任务', goal: '补接口。尚未核实。', worker: 'worker-b', continued: true };
    expect(dispatchNotice([f, f])).toBe('「恢复任务」已交给 worker-b 续做，先做：补接口；结果回来再交代。');
    expect(dispatchNotice([f], new Set(['new']))).toBe('');
    expect(dispatchNotice([{ ...f, ticketId: 'next' }], new Set(['new']))).toContain('worker-b 续做');
  });
});
