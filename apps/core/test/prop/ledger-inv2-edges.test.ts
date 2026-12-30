import { expect, test } from 'vitest';
import { edges, search } from './ledger-inv2-space.ts';

test('反复断线、开工失败八步内，续跑总数不超过两次', () => {
  expect(search(['开工'], 8, ['开工', '开工失败', '断线', '暂停', '确认停下', '继续', '查出毛病', '撞限额', '到点续上']).states).toBeGreaterThan(100);
});

test('撞限额、暂停、对账的岔路上五步内同样成立', () => {
  expect(search(['开工'], 5, ['开工', '做完', '查出毛病', '撞限额', '到点续上', '暂停', '换人', '确认停下', '停止', '继续', '补话', '转交', '重开', '重启', '重启丢进程']).states).toBeGreaterThan(100);
});

test('轮次状态只沿转移表走，另有对账和补话用的两条完成边，终态没有出边', () => {
  const table: Record<string, string[]> = { queued: ['starting', 'failed', 'stop_requested'], starting: ['running', 'failed', 'unknown', 'stop_requested'], running: ['completed', 'failed', 'unknown', 'stop_requested'], stop_requested: ['stopped', 'failed', 'completed'], unknown: ['failed', 'stop_requested'] };
  const seen = [...edges].filter((e) => e.startsWith('round:')).map((e) => e.slice(6).split('>') as [string, string]);
  expect(seen.length).toBeGreaterThanOrEqual(9);
  expect(seen.filter(([a, b]) => !table[a]?.includes(b)).map((e) => e.join('>')).filter((e) => !['starting>completed', 'unknown>completed'].includes(e))).toEqual([]);
  expect(seen.filter(([a]) => ['completed', 'failed', 'stopped'].includes(a))).toEqual([]);
});

test('票状态只走那几条边，回到打开只从已结束来', () => {
  const allowed = ['open>running', 'open>waiting_user', 'open>ended', 'running>waiting_user', 'running>ended', 'waiting_user>running', 'waiting_user>ended', 'ended>open'];
  const seen = [...edges].filter((e) => e.startsWith('ticket:')).map((e) => e.slice(7));
  expect(seen).toContain('ended>open');
  expect(seen.filter((e) => !allowed.includes(e))).toEqual([]);
});
