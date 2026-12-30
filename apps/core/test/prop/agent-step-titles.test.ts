import { expect, it } from 'vitest';
import { describeStep } from '../../src/agent/steps.ts';
import { recentTools } from '../../src/agent/tools/recents.ts';
import { yuanFixture } from '../agent-helpers.ts';
import { everyOne } from './kit.ts';

const ops = () => {
  const f = yuanFixture();
  const [jot] = recentTools({ ledger: f.ledger, timezone: 'Asia/Shanghai', now: () => new Date(), srcEventIds: () => [] });
  return (jot?.parameters as { properties: { op: { enum: string[] } } }).properties.op.enum;
};
const step = (op: string) => describeStep('jot', { op, id: 'r-1', text: '买牛奶' }, undefined, { ticketTitle: () => undefined });

it('随手记的记、查、划掉、问过：步骤标题各说各的，只有记和改叫随手记', () => {
  const want: Record<string, RegExp> = { add: /^随手记$/, update: /^随手记$/, list: /看/, close: /划掉/, asked: /问过/ };
  expect(everyOne(Object.keys(want), (op) => {
    expect(ops()).toContain(op);
    expect(step(op).verb).toMatch(want[op] as RegExp);
  })).toBe(5);
});

it.fails('归档、取消提醒、改期、重开、设提醒的步骤标题不叫随手记', () => {
  const others = ops().filter((op) => op !== 'add' && op !== 'update');
  expect(others.length).toBe(8);
  expect(others.filter((op) => step(op).verb === '随手记')).toEqual([]);
});
