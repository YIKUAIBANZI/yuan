// 设置 → 权限 → 执行权限接口测试 + 跨执行点（Cross-PEP）一致性契约测试。
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import type { PolicyResponse } from '@yuan/shared';
import { loadConfig, watchdogSchema } from '../src/config.ts';
import { Ledger } from '../src/ledger/db.ts';
import { evaluateCommand, evaluateToolCall, policyFloorAllowList } from '../src/policy/pdp.ts';
import type { SettingsDeps } from '../src/settings/http.ts';
import { fakeDesktop } from '../src/platform/fake.ts';
import { mountPolicy } from '../src/settings/policy.ts';
import { applySettings, getPermissionPolicy, type Live } from '../src/settings/store.ts';
import { workersSchema } from '../src/workers/registry.ts';
import { openPermissionPolicy, permissionPolicy } from '../src/workers/permission-policy.ts';
import { testConfig } from './helpers.ts';

function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-policy-')));
  const dataDir = join(root, 'data');
  testConfig(dataDir, 'http://127.0.0.1:9');
  const live = (): Live => ({
    config: loadConfig(join(dataDir, 'config/yuan.yaml')),
    workers: workersSchema.parse({ workers: {}, bash_allow: [], sandbox: false }),
    watchdog: watchdogSchema.parse({}),
  });
  const ledger = new Ledger(dataDir);
  const state = live();
  applySettings(ledger, state);
  const events: string[] = [];
  const deps = { dataDir, ledger, live: state, env: { HOME: root }, desktop: fakeDesktop(), emit: (e: { type: string }) => { events.push(e.type); } } as unknown as SettingsDeps;
  const app = new Hono();
  mountPolicy(app, deps);
  const req = async (method: string, body?: unknown) => {
    const res = await app.request('/api/settings/policy', {
      method,
      headers: { 'Content-Type': 'application/json' },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: await res.json() as PolicyResponse & { error?: string } };
  };
  return { root, dataDir, ledger, deps, live, req, events };
}

describe('settings/policy PAP + Cross-PEP parity', () => {
  it('默认 balanced 档，切预设、改单项进 custom、改回原样自动恢复预设，重启后持久', async () => {
    const t = setup();
    const init = await t.req('GET');
    expect(init.status).toBe(200);
    expect(init.body.policy.preset).toBe('balanced');
    expect(init.body.policy.allow_tmp_delete).toBe(true);
    expect(init.body.policy.rules.delete).toBe('ask');
    expect(init.body.policy.rules.credentials).toBe('deny');

    // 切到极速档
    const turbo = await t.req('PUT', { preset: 'turbo' });
    expect(turbo.status).toBe(200);
    expect(turbo.body.policy.preset).toBe('turbo');
    expect(turbo.body.policy.rules.delete).toBe('allow');
    expect(turbo.body.policy.rules.merge).toBe('allow');
    expect(turbo.body.policy.rules.credentials).toBe('deny');
    expect(t.deps.live.policy?.preset).toBe('turbo');

    // 单改一项 delete -> deny，自动变为 custom
    const custom = await t.req('PUT', { action: 'delete', effect: 'deny' });
    expect(custom.status).toBe(200);
    expect(custom.body.policy.preset).toBe('custom');
    expect(custom.body.policy.rules.delete).toBe('deny');

    // 关掉 /tmp 删除豁免
    const noTmp = await t.req('PUT', { allow_tmp_delete: false });
    expect(noTmp.body.policy.allow_tmp_delete).toBe(false);

    // 重启后重新 applySettings，状态完全一致
    const fresh = t.live();
    applySettings(t.ledger, fresh);
    expect(fresh.policy).toEqual(noTmp.body.policy);
    expect(getPermissionPolicy(t.ledger)).toEqual(noTmp.body.policy);
  });

  it('安全底线 credentials 不能被 API 放宽为 allow 或 ask', async () => {
    const t = setup();
    expect((await t.req('PUT', { action: 'credentials', effect: 'allow' })).status).toBe(400);
    expect((await t.req('PUT', { action: 'credentials', effect: 'ask' })).status).toBe(400);
    expect(t.deps.live.policy?.rules.credentials).toBe('deny');
  });

  it('跨执行点（Cross-PEP）100% 同源一致：改一次设置，前台 bash/ACP、工人 open/sandbox、垫片白名单同步生效', async () => {
    const t = setup();
    const corpus = [
      'ls -la /tmp',
      'npm install',
      'rm -rf /repo/important',
      '/bin/rm -rf /repo/important',
      'rm -rf /tmp/scratch-file',
      'git merge feature',
      'git push origin main',
      'sudo echo hi',
      'security find-generic-password -s x',
    ];

    for (const preset of ['balanced', 'turbo', 'strict'] as const) {
      await t.req('PUT', { preset });
      const policy = t.deps.live.policy;
      if (!policy) throw new Error('PUT 之后应有 policy');
      for (const cmd of corpus) {
        const bashVerdict = evaluateCommand(cmd, policy, { cwd: '/repo', home: t.root });
        const agyVerdict = evaluateToolCall({ kind: 'execute', rawInput: { CommandLine: cmd, Cwd: '/repo' }, home: t.root }, policy);
        const workerOpen = openPermissionPolicy({ toolCall: { name: 'Bash', kind: 'execute', rawInput: { command: cmd } } }, policy, { cwd: '/repo', home: t.root });
        const workerSandbox = permissionPolicy({ toolCall: { name: 'Bash', rawInput: { command: cmd } } }, '/repo', [], 'sandbox', false, undefined, policy);

        expect(agyVerdict.effect, `${preset} agy: ${cmd}`).toBe(bashVerdict.effect);
        expect(workerOpen.effect, `${preset} worker-open: ${cmd}`).toBe(bashVerdict.effect);
        expect(workerSandbox.effect, `${preset} worker-sandbox: ${cmd}`).toBe(bashVerdict.effect);
        expect(workerOpen.allow, `${preset} worker-open allow: ${cmd}`).toBe(bashVerdict.effect === 'allow');
      }
      // 垫片额外放行名单也与策略一致
      expect(policyFloorAllowList(policy).includes('merge')).toBe(preset === 'turbo');
    }
  });
});
