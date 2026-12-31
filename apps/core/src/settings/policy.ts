// 设置 → 权限 → 执行权限（统一 PDP 策略管理点 PAP）：三套预设（极速/均衡/严格）+ 按动作类别三态开关（允许/每次询问/禁止）+ /tmp 删除豁免。
import type { Context, Hono } from 'hono';
import { z } from 'zod';
import {
  LOCKED_POLICY_ACTIONS,
  POLICY_ACTIONS,
  POLICY_EFFECTS,
  normalizePermissionPolicy,
  policyFromPreset,
  type BuiltinPolicyPreset,
  type PermissionPolicy,
  type PolicyAction,
  type PolicyActionItem,
  type PolicyEffect,
  type PolicyPresetItem,
  type PolicyResponse,
} from '@yuan/shared';
import { platform } from '../platform/index.ts';
import { change, type SettingsDeps } from './http.ts';
import { getPermissionPolicy } from './store.ts';

const PRESETS: PolicyPresetItem[] = [
  { id: 'turbo', label: '极速', description: '允许日常读写、删除和合并，推送与外发需要确认' },
  { id: 'balanced', label: '均衡', description: '允许日常读写，删除、推送、外发与提权需要确认' },
  { id: 'strict', label: '严格', description: '仅允许只读命令，写入需要确认，禁止删除' },
];

const EFFECTS: { id: PolicyEffect; label: string }[] = [
  { id: 'allow', label: '允许' },
  { id: 'ask', label: '每次询问' },
  { id: 'deny', label: '禁止' },
];

const ACTION_META: Record<PolicyAction, { label: string; description: string }> = {
  read_cmd: { label: '只读查询', description: 'ls、cat、rg、git status 等查看类命令' },
  write_cmd: { label: '常规写入与运行', description: '编辑文件、安装依赖、运行测试与脚本' },
  delete: { label: '删除与不可逆覆盖', description: 'rm、find -delete、git clean -f、git reset --hard 等' },
  push: { label: '推送代码', description: 'git push、gh repo create --push' },
  merge: { label: '合并分支', description: 'git merge' },
  publish: { label: '发布包', description: 'npm publish、pnpm publish' },
  deploy: { label: '部署上线', description: 'vercel deploy、wrangler deploy 等' },
  external_send: { label: '对外发帖与评论', description: 'gh pr / issue create、comment 等' },
  privilege: { label: '提权执行', description: platform.info.os === 'mac' ? 'sudo 等系统提权命令' : 'sudo 等以管理员身份运行的命令' },
  credentials: { label: `凭据与${platform.info.vault}`, description: `${platform.shell.vaultTools[0]} 等读取密钥与登录信息（安全底线）` },
};

const updateBody = z.union([
  z.strictObject({ preset: z.enum(['turbo', 'balanced', 'strict']) }),
  z.strictObject({ action: z.enum(POLICY_ACTIONS), effect: z.enum(POLICY_EFFECTS) }),
  z.strictObject({ allow_tmp_delete: z.boolean() }),
]);

function view(deps: SettingsDeps): PolicyResponse {
  const policy: PermissionPolicy = deps.live.policy ?? getPermissionPolicy(deps.ledger);
  const actions: PolicyActionItem[] = POLICY_ACTIONS.map((id) => {
    const locked = LOCKED_POLICY_ACTIONS.includes(id);
    return {
      id,
      label: ACTION_META[id].label,
      description: ACTION_META[id].description,
      effect: policy.rules[id],
      ...(locked && { locked: true as const }),
    };
  });
  return { policy, presets: PRESETS, effects: EFFECTS, actions };
}

export function mountPolicy(app: Hono, deps: SettingsDeps): void {
  app.get('/api/settings/policy', (c: Context) => c.json(view(deps)));

  app.put('/api/settings/policy', async (c: Context) => {
    const parsed = updateBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: '参数无效' }, 400);
    const before = deps.live.policy ?? getPermissionPolicy(deps.ledger);
    const data = parsed.data;
    let next: PermissionPolicy;
    if ('preset' in data) {
      next = policyFromPreset(data.preset as BuiltinPolicyPreset, before.allow_tmp_delete);
    } else if ('action' in data) {
      if (LOCKED_POLICY_ACTIONS.includes(data.action) && data.effect !== 'deny') {
        return c.json({ error: `凭据与${platform.info.vault}是安全底线，不能放宽` }, 400);
      }
      next = normalizePermissionPolicy({
        ...before,
        rules: { ...before.rules, [data.action]: data.effect },
      });
    } else {
      next = normalizePermissionPolicy({ ...before, allow_tmp_delete: data.allow_tmp_delete });
    }
    if (JSON.stringify(before) !== JSON.stringify(next)) {
      change(deps, 'permissions.policy', next, 'owner', { before });
    }
    return c.json(view(deps));
  });
}
