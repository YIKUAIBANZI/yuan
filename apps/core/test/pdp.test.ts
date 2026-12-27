import { describe, expect, it } from 'vitest';
import { DEFAULT_PERMISSION_POLICY, normalizePermissionPolicy, policyFromPreset } from '@yuan/shared';
import { evaluateCommand, evaluateToolCall, isYuanMcpToolCall } from '../src/policy/pdp.ts';

describe('unified PDP', () => {
  it('默认 balanced 档：日常只读和常规开发命令静默放行，不触发审批', () => {
    for (const cmd of [
      'ls -la ~/yuan-data/run/heartbeat',
      'rg -n "foo" apps/core/src',
      'git status --short && git diff --stat',
      'git commit -m "fix bug"',
      'pnpm test',
      'python3 script.py',
      'echo "rm -rf /" > /dev/null',
    ]) {
      expect(evaluateCommand(cmd, DEFAULT_PERMISSION_POLICY, { cwd: '/repo' }).effect, cmd).toBe('allow');
    }
  });

  it('对抗绕过矩阵：18 种静态可识别删除与破坏写法全部拦住（含绝对路径、包装器、转义、子 shell、脚本）', () => {
    const destructive = [
      'rm -rf ./important',
      '/bin/rm -rf ./important',
      'command rm -f secret.txt',
      'env -u PATH /bin/rm -rf foo',
      '\\rm -f foo',
      'echo "$(rm -rf foo)"',
      'echo "`rm -rf foo`"',
      'bash -c "rm -rf foo"',
      'find . -name "*.ts" -delete',
      'find . -name "*.ts" -exec rm {} +',
      'ls *.ts | xargs rm -f',
      'rsync -a --delete src/ dst/',
      'git clean -fdx',
      'git reset --hard HEAD~5',
      'git branch -D feature',
      'git checkout -- .',
      'python3 -c "import os; os.unlink(\'a.txt\')"',
      'node -e "require(\'fs\').rmSync(\'a.txt\')"',
    ];
    for (const cmd of destructive) {
      const res = evaluateCommand(cmd, DEFAULT_PERMISSION_POLICY, { cwd: '/repo' });
      expect(res.effect, cmd).toBe('ask');
      expect(res.action, cmd).toBe('delete');
    }
  });

  it('/tmp 豁免：allow_tmp_delete=true 时仅删除 /tmp 内具体路径直接放行，越界或含变量仍拦截', () => {
    const ok = [
      'rm -rf /tmp/yuan-shot && echo ok',
      'rm -f /private/tmp/cache.txt',
      'rm -f foo.txt', // cwd is /tmp/sub
    ];
    expect(evaluateCommand(ok[0] as string, DEFAULT_PERMISSION_POLICY, { cwd: '/repo' }).effect).toBe('allow');
    expect(evaluateCommand(ok[1] as string, DEFAULT_PERMISSION_POLICY, { cwd: '/repo' }).effect).toBe('allow');
    expect(evaluateCommand(ok[2] as string, DEFAULT_PERMISSION_POLICY, { cwd: '/tmp/sub' }).effect).toBe('allow');

    // 越界、删 /tmp 自身、含通配符/变量、混入非 /tmp 目标：全部 fail-safe 拦截
    for (const bad of [
      'rm -rf /tmp',
      'rm -rf /tmp/../Users/me',
      'rm -rf /tmp/$DIR',
      'rm -rf /tmp/ok /Users/me/real.txt',
      'rm -rf /tmp/*',
    ]) {
      expect(evaluateCommand(bad, DEFAULT_PERMISSION_POLICY, { cwd: '/repo' }).effect, bad).toBe('ask');
    }

    // 关掉 allow_tmp_delete 后，连 /tmp 也要问
    const noTmp = { ...DEFAULT_PERMISSION_POLICY, allow_tmp_delete: false };
    expect(evaluateCommand('rm -rf /tmp/yuan-shot', noTmp, { cwd: '/repo' }).effect).toBe('ask');
  });

  it('严格遵守 deny > ask > allow 优先级，且 credentials 永远锁定 deny', () => {
    // 组合命令同时含 read_cmd (allow) + delete (ask) + credentials (deny) -> deny
    const res = evaluateCommand('ls && rm -rf /repo/a && security find-generic-password -s x', DEFAULT_PERMISSION_POLICY, { cwd: '/repo' });
    expect(res.effect).toBe('deny');
    expect(res.action).toBe('credentials');

    // 即使试图把 credentials 改成 allow，归一化后依然锁死 deny
    const hacked = normalizePermissionPolicy({
      preset: 'turbo',
      rules: { ...policyFromPreset('turbo').rules, credentials: 'allow' },
    });
    expect(hacked.rules.credentials).toBe('deny');
    expect(evaluateCommand('security dump-keychain', hacked).effect).toBe('deny');
  });

  it('三套预设行为区分：turbo 放行 rm/merge，balanced 卡 rm，strict 连常规写入都问且硬拒 rm', () => {
    const turbo = policyFromPreset('turbo');
    const balanced = policyFromPreset('balanced');
    const strict = policyFromPreset('strict');

    expect(evaluateCommand('rm -rf /repo/a', turbo, { cwd: '/repo' }).effect).toBe('allow');
    expect(evaluateCommand('rm -rf /repo/a', balanced, { cwd: '/repo' }).effect).toBe('ask');
    expect(evaluateCommand('rm -rf /repo/a', strict, { cwd: '/repo' }).effect).toBe('deny');

    expect(evaluateCommand('npm install', balanced).effect).toBe('allow');
    expect(evaluateCommand('npm install', strict).effect).toBe('ask');
    expect(evaluateCommand('ls -la', strict).effect).toBe('allow');
  });

  it('识别各家 ACP / MCP 工具调用与 Antigravity 的 CommandLine 字段', () => {
    // Antigravity 调元自己的 MCP 工具 -> 直接放行（执行点自行拦截）
    expect(isYuanMcpToolCall({
      name: 'yuan_recall',
      kind: 'other',
      meta: { mcp: { server: 'yuan', tool: 'recall' }, is_mcp_tool_call: true },
    })).toBe(true);
    expect(evaluateToolCall({
      name: 'yuan_bash',
      kind: 'other',
      meta: { mcp: { server: 'yuan', tool: 'bash' }, is_mcp_tool_call: true },
    }, DEFAULT_PERMISSION_POLICY).effect).toBe('allow');

    // Antigravity 1.6.2 的实录形状：没有 _meta，kind 是 execute，服务名在 rawInput 里
    const agyMcp = (ServerName: string) => evaluateToolCall({
      name: 'call_mcp_tool',
      kind: 'execute',
      rawInput: { Arguments: { count: 5, query: '今日新闻' }, ServerName, ToolName: 'web_search' },
    }, DEFAULT_PERMISSION_POLICY).effect;
    expect(agyMcp('yuan')).toBe('allow');
    expect(agyMcp('别的服务')).toBe('ask');

    // Antigravity 内置 shell（PascalCase CommandLine）
    expect(evaluateToolCall({
      kind: 'execute',
      rawInput: { CommandLine: 'ls -la /tmp', Cwd: '/repo' },
    }, DEFAULT_PERMISSION_POLICY).effect).toBe('allow');
    expect(evaluateToolCall({
      kind: 'execute',
      rawInput: { CommandLine: 'rm -rf /repo/important', Cwd: '/repo' },
    }, DEFAULT_PERMISSION_POLICY).effect).toBe('ask');

    // 绝对路径 git push 也能识别
    expect(evaluateCommand('/usr/bin/git push origin main', DEFAULT_PERMISSION_POLICY).action).toBe('push');
  });
});
