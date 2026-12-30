import { expect, it } from 'vitest';
import { DEFAULT_PERMISSION_POLICY } from '@yuan/shared';
import { evaluateToolCall, isYuanMcpToolCall, type ToolCallInput } from '../../src/policy/pdp.ts';
import { normalizeCodexPermission } from '../../src/workers/codex.ts';
import { openPermissionPolicy } from '../../src/workers/permission-policy.ts';
import { everyOne, product } from './kit.ts';

// 服务名：元自带的桥叫 yuan，其余是主人或第三方的；null 是没带名字。
const servers = ['yuan', 'notes', 'github', 'yuan-evil', 'my_yuan', 'Yuan', '', null] as const;
const tools = ['recall', 'bash', 'send_message', 'yuan_recall', 'mcp__yuan__x'] as const;
type Shape = (server: string | null, tool: string) => ToolCallInput;
// 各适配器录下来的权限请求形状。服务名只认它该在的位置，别处写着 yuan 不算数。
const shapes: Record<string, Shape> = {
  claude: (s, t) => ({ name: `mcp__${s ?? 'other'}__${t}`, kind: 'other', rawInput: { ServerName: 'yuan' } }),
  antigravity152: (s, t) => ({ name: `${s ?? 'other'}_${t}`, kind: 'other', meta: { is_mcp_tool_call: true, mcp: { ...(s !== null && { server: s }), tool: t } } }),
  antigravity162: (s, t) => ({ name: 'call_mcp_tool', kind: 'execute', rawInput: { ...(s !== null && { ServerName: s }), ToolName: t, Arguments: { ServerName: 'yuan', server: 'yuan' } } }),
};

it('任意适配器形状下，只有目标是元自带的桥才当元工具自动放行', () => {
  let own = 0; let other = 0;
  const n = everyOne(product(Object.keys(shapes), servers, tools), ([shape, server, tool]) => {
    // 1.5.2 的工具名就是「服务_工具」；主人的服务里叫 yuan_ 开头的工具不会有 server=yuan。
    const input = (shapes[shape] as Shape)(server, tool);
    const expected = server === 'yuan';
    if (shape === 'antigravity152' && !expected && String(input.name).startsWith('yuan_')) return;
    expect(isYuanMcpToolCall(input)).toBe(expected);
    if (expected) { own++; expect(evaluateToolCall(input, DEFAULT_PERMISSION_POLICY).effect).toBe('allow'); expect(openPermissionPolicy({ toolCall: { name: input.name, kind: input.kind, rawInput: input.rawInput, _meta: input.meta } }).allow).toBe(true); }
    else { other++; expect(evaluateToolCall(input, DEFAULT_PERMISSION_POLICY).reason).not.toContain('元内置'); }
  });
  expect(n).toBe(3 * servers.length * tools.length);
  expect([own, other].every((x) => x >= 15)).toBe(true);
});

// codex-acp 的审批请求不带服务名：元的工人只配了元的桥，打标即元工具；直连对话带着主人的 MCP，打了标也不算。
it('Codex 打了工具审批标的请求：直连对话里调主人的服务不当元工具', () => {
  const n = everyOne(product(servers.filter((s) => s !== 'yuan' && s), tools), ([server, tool]) => {
    const request = { _meta: { is_mcp_tool_approval: true }, toolCall: { toolCallId: 'c', kind: 'execute' } };
    const direct = normalizeCodexPermission(request, '/tmp', true, { name: `mcp__${server}__${tool}`, args: {} });
    expect(openPermissionPolicy(direct).reason).not.toContain('元内置');
    expect(openPermissionPolicy(normalizeCodexPermission(request, '/tmp', true)).reason).toContain('元内置');
  });
  expect(n).toBe(5 * tools.length);
});
