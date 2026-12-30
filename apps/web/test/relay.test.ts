import { expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { PlanStepView, PlanView } from '@yuan/shared';
import { relayLines, isRelay, RelayLog } from '../src/relay.tsx';

const step = (key: string, name: string, over: Partial<PlanStepView> = {}): PlanStepView => ({
  key, title: `${name}的活`, expect: '', worker: null, model: null, effort: null, after: [], status: 'pending', ticket_id: null, redo_of: null, note: null, bot: { name }, ...over,
});
const plan = (steps: PlanStepView[]): PlanView => ({ id: 'p', turn_id: 't', title: '录屏工具', status: 'active', stop_reason: null, rev: 1, steps, revisions: [] });
const hand = (summary: string) => ({ summary, outputs: [], checks: [], decisions: [], open: [] });

it('群里按时间排：元交活、专岗交东西、下一个问上一个、上一个答', () => {
  const lines = relayLines(plan([
    step('a', '调研', { status: 'passed', started_at: '2026-12-23T01:00:00Z', ended_at: '2026-12-23T01:05:00Z', hand: hand('查到三款') }),
    step('b', '写作', { status: 'running', started_at: '2026-12-23T01:05:01Z', asks: [{ to: '调研', question: '15 刀是月付吗', at: '2026-12-23T01:06:00Z', answer: '是', answered_at: '2026-12-23T01:06:30Z' }] }),
    step('c', '核价'),
  ]), '元', (id) => id);
  expect(lines.map((l) => `${l.who ?? '元'}${l.to ? `→${l.to}` : ''}：${l.text}`)).toEqual([
    '元→调研：调研的活', '调研：查到三款', '元→写作：写作的活', '写作→调研：15 刀是月付吗', '调研→写作：是',
  ]);
});

it('问元的那句由元答；没有专岗的清单不画成群', () => {
  const lines = relayLines(plan([step('a', '调研', { status: 'running', started_at: '2026-12-23T01:00:00Z', asks: [{ to: null, question: '要不要算年付', at: '2026-12-23T01:01:00Z', answer: '不用', answered_at: '2026-12-23T01:02:00Z' }] })]), '元', (id) => id);
  expect(lines.slice(1).map((l) => [l.who, l.to])).toEqual([['调研', '元'], [null, '调研']]);
  const worker = step('a', '调研', { worker: 'codex' }); delete worker.bot;
  expect(isRelay(plan([worker]))).toBe(false);
});

it('专岗交了活、等元给结论：群里那一行写「等待<元的名字>审核」', () => {
  const shown = renderToStaticMarkup(createElement(RelayLog, { plan: plan([step('a', '调研', { status: 'judging', ticket_id: 't1', started_at: '2026-12-23T01:00:00Z' })]), name: '阿元', files: [], workerLabel: (id: string) => id, onFile: vi.fn(), onTask: vi.fn() }));
  expect(shown).toContain('等待阿元审核');
});
