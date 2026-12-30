import { expect, it } from 'vitest';
import { notify } from '../src/recents/notifications.ts';
import { createSchedule } from '../src/scheduler/store.ts';
import { schedFixture } from './scheduler-helpers.ts';

const at = new Date('2026-12-02T13:30:00+08:00');
const now = new Date('2026-12-02T10:00:00+08:00');

function rig() {
  const f = schedFixture('2026-12-02T10:00:00+08:00');
  const fireDue = () => { f.clock.ms = at.getTime(); f.tick(); };
  return { f, fireDue };
}

it('一次性提醒定时到点：收一条「提醒」来话，文字包在数据块里，可先查不替他办，一定要响', () => {
  const { f, fireDue } = rig();
  notify(f.ledger, '去机场接人', at, now, null, []);
  fireDue();
  const got = f.accepted.filter((a) => a.scheduleName === '提醒');
  expect(got).toHaveLength(1);
  const text = got[0]?.text as string;
  expect(text).toMatch(/<yuan_data kind="notification">[^<]*去机场接人[^<]*<\/yuan_data>/);
  expect(text).toContain('不勾完待办');
  expect(text).toContain('可以先用搜索或只读工具查天气、路况、营业时间');
  expect(text).toContain('查到了再提');
  expect(text).toContain('只查，不替他办');
  expect(text).toContain('不提天气、路况、路上要多久');
  expect(text).not.toContain('NO_REPLY');
});

it('普通定时到点：来话就是它自己的 prompt，不带提醒那段', () => {
  const { f, fireDue } = rig();
  createSchedule(f.ledger, { name: '喝水', prompt: '叫主人喝水', kind: 'once', cron: null, at: at.toISOString(), next_at: at.toISOString() }, now);
  fireDue();
  expect(f.accepted.filter((a) => a.scheduleName === '喝水').map((a) => a.text)).toEqual(['叫主人喝水']);
});
