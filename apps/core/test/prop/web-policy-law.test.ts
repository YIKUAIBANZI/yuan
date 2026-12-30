import { expect, it, test } from 'vitest';
import { detectPolicyPreset, normalizePermissionPolicy, policyFromPreset, POLICY_ACTIONS, POLICY_EFFECTS, PRESET_RULES, type PermissionPolicy } from '@yuan/shared';
import { everyOne, product } from './kit.ts';

const PRESETS = ['turbo', 'balanced', 'strict', 'custom'] as const;
const same = (a: PermissionPolicy, b: PermissionPolicy) => a.preset === b.preset && a.allow_tmp_delete === b.allow_tmp_delete && POLICY_ACTIONS.every((k) => a.rules[k] === b.rules[k]);
const must = (ok: boolean, what: string) => { if (!ok) throw new Error(what); };

it('任意完整规则表归一化两次等于一次，凭据永远拒绝', () => {
  const axes = POLICY_ACTIONS.map(() => POLICY_EFFECTS);
  let custom = 0;
  const n = everyOne(product(...axes), (row) => {
    const rules = Object.fromEntries(POLICY_ACTIONS.map((k, i) => [k, row[i]])) as PermissionPolicy['rules'];
    for (const preset of PRESETS) {
      const once = normalizePermissionPolicy({ preset, rules });
      must(once.rules.credentials === 'deny', '凭据没锁');
      must(POLICY_ACTIONS.every((k) => k === 'credentials' || once.rules[k] === rules[k]), '给了的规则被改了');
      must(once.preset === detectPolicyPreset(once.rules), '预设名和规则不符');
      must(same(normalizePermissionPolicy(once), once), '不幂等');
      if (once.preset === 'custom') custom++;
    }
  });
  expect(n).toBe(3 ** 10);
  expect(custom).toBeGreaterThan(200_000);
});

it('缺项的配置归一化后补齐且幂等', () => {
  const n = everyOne(product([undefined, ...PRESETS], POLICY_ACTIONS, [undefined, ...POLICY_EFFECTS], [undefined, true, false]), ([preset, action, effect, tmp]) => {
    const once = normalizePermissionPolicy({ ...(preset && { preset }), ...(effect && { rules: { [action]: effect } as PermissionPolicy['rules'] }), ...(tmp !== undefined && { allow_tmp_delete: tmp }) });
    must(POLICY_ACTIONS.every((k) => POLICY_EFFECTS.includes(once.rules[k])), '缺项');
    must(once.rules.credentials === 'deny', '凭据没锁');
    must(same(normalizePermissionPolicy(once), once), '不幂等');
  });
  expect(n).toBe(5 * 10 * 4 * 3);
});

it('三套预设两两不同，用预设生成等于按预设归一化，反认回原名', () => {
  const names = ['turbo', 'balanced', 'strict'] as const;
  expect(everyOne(product(names, names), ([a, b]) => { must((a === b) === POLICY_ACTIONS.every((k) => PRESET_RULES[a][k] === PRESET_RULES[b][k]), '预设重了'); })).toBe(9);
  expect(everyOne(product(names, [true, false]), ([p, tmp]) => {
    must(same(policyFromPreset(p, tmp), normalizePermissionPolicy({ preset: p, allow_tmp_delete: tmp })), '两条路不一样');
    must(detectPolicyPreset(policyFromPreset(p).rules) === p, '认不回来');
  })).toBe(6);
});

test.fails('预设名写成对象自带的属性名时归一化仍然补齐每一项', () => {
  const once = normalizePermissionPolicy({ preset: 'toString' as 'turbo' });
  expect(Object.keys(once.rules).sort()).toEqual([...POLICY_ACTIONS].sort());
});
