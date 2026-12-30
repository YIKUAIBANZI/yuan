// 统一权限策略（PDP/PAP 真相源）：三态裁决（allow / ask / deny，拒绝优先）、三套预设与自定义覆写。
export const POLICY_EFFECTS = ['allow', 'ask', 'deny'] as const;
export type PolicyEffect = (typeof POLICY_EFFECTS)[number];

export const POLICY_ACTIONS = [
  'read_cmd',
  'write_cmd',
  'delete',
  'push',
  'merge',
  'publish',
  'deploy',
  'external_send',
  'privilege',
  'credentials',
] as const;
export type PolicyAction = (typeof POLICY_ACTIONS)[number];

export const POLICY_PRESETS = ['turbo', 'balanced', 'strict', 'custom'] as const;
export type PolicyPreset = (typeof POLICY_PRESETS)[number];
export type BuiltinPolicyPreset = Exclude<PolicyPreset, 'custom'>;

/** 地板级硬禁项：永远为 deny，界面带锁，接口拒绝放宽。 */
export const LOCKED_POLICY_ACTIONS: readonly PolicyAction[] = ['credentials'];

export type PermissionPolicy = {
  preset: PolicyPreset;
  rules: Record<PolicyAction, PolicyEffect>;
  /** 允许在 /tmp、/private/tmp 内直接删文件（不触发 delete 确认）。 */
  allow_tmp_delete: boolean;
};

export const PRESET_RULES: Record<BuiltinPolicyPreset, Record<PolicyAction, PolicyEffect>> = {
  turbo: {
    read_cmd: 'allow',
    write_cmd: 'allow',
    delete: 'allow',
    push: 'ask',
    merge: 'allow',
    publish: 'ask',
    deploy: 'ask',
    external_send: 'ask',
    privilege: 'ask',
    credentials: 'deny',
  },
  balanced: {
    read_cmd: 'allow',
    write_cmd: 'allow',
    delete: 'ask',
    push: 'ask',
    merge: 'ask',
    publish: 'ask',
    deploy: 'ask',
    external_send: 'ask',
    privilege: 'ask',
    credentials: 'deny',
  },
  strict: {
    read_cmd: 'allow',
    write_cmd: 'ask',
    delete: 'deny',
    push: 'ask',
    merge: 'ask',
    publish: 'ask',
    deploy: 'ask',
    external_send: 'ask',
    privilege: 'ask',
    credentials: 'deny',
  },
};

export const DEFAULT_PERMISSION_POLICY: PermissionPolicy = {
  preset: 'balanced',
  rules: { ...PRESET_RULES.balanced },
  allow_tmp_delete: true,
};

export const POLICY_EFFECT_RANK: Record<PolicyEffect, number> = { allow: 1, ask: 2, deny: 3 };

/** 根据规则表自动识别是否完全匹配某个预设；不匹配则返回 custom。 */
export function detectPolicyPreset(rules: Record<PolicyAction, PolicyEffect>): PolicyPreset {
  for (const preset of ['turbo', 'balanced', 'strict'] as const) {
    const target = PRESET_RULES[preset];
    if (POLICY_ACTIONS.every((action) => rules[action] === target[action])) return preset;
  }
  return 'custom';
}

/** 归一化策略：补全缺省项、强锁 credentials=deny、重算 preset。 */
export function normalizePermissionPolicy(raw?: Partial<PermissionPolicy> | null): PermissionPolicy {
  const base = raw?.preset && raw.preset !== 'custom' && Object.hasOwn(PRESET_RULES, raw.preset)
    ? PRESET_RULES[raw.preset]
    : PRESET_RULES.balanced;
  const rules = { ...base } as Record<PolicyAction, PolicyEffect>;
  if (raw?.rules && typeof raw.rules === 'object') {
    for (const action of POLICY_ACTIONS) {
      const v = raw.rules[action];
      if (v === 'allow' || v === 'ask' || v === 'deny') rules[action] = v;
    }
  }
  for (const locked of LOCKED_POLICY_ACTIONS) rules[locked] = 'deny';
  return {
    preset: detectPolicyPreset(rules),
    rules,
    allow_tmp_delete: raw?.allow_tmp_delete ?? true,
  };
}

/** 用预设生成完整策略（保留或指定 allow_tmp_delete）。 */
export function policyFromPreset(preset: BuiltinPolicyPreset, allowTmpDelete = true): PermissionPolicy {
  return {
    preset,
    rules: { ...PRESET_RULES[preset] },
    allow_tmp_delete: allowTmpDelete,
  };
}
