// 工人交活时的做法小结：给起草技能的看，主人看不到。
import { parseReport } from '@yuan/shared';
import { expect, it } from 'vitest';
import { withoutNotes, workerNotes } from '../src/workers/deliverables.ts';

it('最多收 3 条，从给人看的话里摘掉那一行', () => {
  const said = '做好了\nYUAN_NOTES: ["甲"," 乙 ","","丙","丁"]\nYUAN_DELIVERABLES: []';
  expect(workerNotes(said)).toEqual(['甲', '乙', '丙']);
  expect(withoutNotes(said)).toBe('做好了\nYUAN_DELIVERABLES: []');
});

it('格式坏了当没写，那一行照样不给主人看', () => {
  for (const line of ['YUAN_NOTES: 先登录', 'YUAN_NOTES: ["没写完', 'YUAN_NOTES: [1,2]']) {
    expect(workerNotes(`做好了\n${line}`)).toEqual([]);
    expect(withoutNotes(`做好了\n${line}`)).toBe('做好了');
  }
});

it('看板排汇报时不出这一行', () => {
  expect(JSON.stringify(parseReport('做好了。\nYUAN_NOTES: ["先登录"]'))).not.toContain('先登录');
});
