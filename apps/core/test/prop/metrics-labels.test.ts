import { expect, it } from 'vitest';
import { METRICS } from '../../src/metrics/defs.ts';
import { everyOne } from './kit.ts';

// 账本里的状态、动作、对象名：主人看不懂，不该出现在指标名和单位上。
const INSIDE = /(?<![a-z_])(done|end|ended|push|merge|failed|running|waiting_user|outcome|status|ticket|assignment|steer|reopen|reject)(?![a-z_])/i;

it('任何指标的名字和单位都不带账本里的内部词', () => {
  expect(INSIDE.test('判 done 后被打回')).toBe(true);
  const checked = everyOne(METRICS, (m) => { expect(`${m.label} ${m.unit}`).not.toMatch(INSIDE); });
  expect(checked).toBe(METRICS.length);
  expect(checked).toBeGreaterThan(20);
});
