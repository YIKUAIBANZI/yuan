// codex-acp 2.5.0 形状的 JSON-RPC 替身（形状来自 ~/yuan-m5/codex-worker 探针实录）；不运行真实 Codex、不联网。
// 用法：node fake-codex-agent.ts <场景> <日志>。场景：normal | commit | slow:<毫秒> | no-usage | wrong-version | bad-mode | mode-error | bad-model
//   | quota | permissions | mcp | warning | claude-init | resume-wrong-id | reject-cancel（实测 0.165：无 decline，拒绝只能 cancel 结束本轮；续会话后提交）
import { execFileSync } from 'node:child_process';
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
const [scene = 'normal', log] = process.argv.slice(2);
const record = (value: unknown) => { if (log) appendFileSync(log, JSON.stringify(value) + '\n'); };
record({ kind: 'env', env: process.env, pid: process.pid });
const send = (value: unknown) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value as object }) + '\n');
const sid = 'codex-session';
let cwd = process.cwd(); let promptId: number | string | undefined; let model = 'gpt-6.1-sol'; let mode = 'read-only'; let effort: string | undefined;
const update = (value: unknown) => send({ method: 'session/update', params: { sessionId: sid, update: value } });
const configOptions = () => [
  { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: mode, options: ['read-only', 'workspace-write', 'agent', 'agent-full-access'].map(value => ({ value, name: value })) },
  { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: model, options: [{ value: 'gpt-6.1-sol', name: 'gpt-6.1-sol' }] },
  ...(effort === undefined ? [] : [{ id: 'reasoning_effort', name: 'Reasoning effort', category: 'thought_level', type: 'select', currentValue: effort, options: [] }]),
];
const commandOptions = [{ optionId: 'allow_once', name: 'Yes', kind: 'allow_once' }, { optionId: 'allow_for_session', name: 'Always', kind: 'allow_always' }, { optionId: 'decline', name: 'No, continue without running it', kind: 'reject_once' }, { optionId: 'cancel', name: 'No, and tell Codex what to do differently', kind: 'reject_once' }];
const editOptions = [{ optionId: 'allow_once', name: 'Yes', kind: 'allow_once' }, { optionId: 'allow_for_session', name: 'Always', kind: 'allow_always' }, { optionId: 'cancel', name: 'No', kind: 'reject_once' }];
// 依次发出的权限请求：每条回复后再发下一条，全部回完再结束本轮。
const permissionQueue: unknown[] = [];
let pending: number | undefined;
let resumed = false; let notices = false;
const cancelOnlyOptions = [{ optionId: 'approved', name: 'Yes', kind: 'allow_once' }, { optionId: 'abort', name: 'No, and tell Codex what to do differently', kind: 'reject_once' }];
function nextPermission() {
  const p = permissionQueue.shift();
  if (!p) { finish(); return; }
  pending = 700 + permissionQueue.length;
  send({ id: pending, method: 'session/request_permission', params: { sessionId: sid, ...p as object } });
}
function finish() {
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'fake codex 完成，没有运行真实模型' } });
  send({ id: promptId, result: { stopReason: 'end_turn', ...(scene !== 'no-usage' && { usage: { totalTokens: 1234, inputTokens: 1000, outputTokens: 234 } }) } });
}
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line) as { id?: number | string; method?: string; params?: Record<string, unknown>; result?: unknown };
  record(msg);
  if (!msg.method) {
    if (msg.id === pending) {
      pending = undefined;
      if ((msg.result as { outcome?: { optionId?: string } } | undefined)?.outcome?.optionId === 'abort') { permissionQueue.length = 0; send({ id: promptId, result: { stopReason: 'cancelled' } }); return; }
      nextPermission();
    }
    return;
  }
  if (msg.method === 'initialize') notices = Boolean((msg.params?.clientCapabilities as { session?: { notices?: unknown } } | undefined)?.session?.notices);
  if (msg.method === 'initialize') send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: '@agentclientprotocol/codex-acp', version: scene === 'wrong-version' ? '2.4.0' : '2.13.0' } } });
  if (msg.method === 'session/resume') resumed = true;
  if (msg.method === 'account/rateLimits/read') {
    const now = Math.floor(Date.now() / 1000);
    send({ id: msg.id, result: { rateLimits: { primary: { usedPercent: 30, windowDurationMins: 300, resetsAt: now + 2 * 3600 }, secondary: { usedPercent: 12, windowDurationMins: 10080, resetsAt: now + 3 * 86400 } } } });
  }
  if (msg.method === 'session/new' || msg.method === 'session/resume') {
    cwd = (msg.params?.cwd as string | undefined) ?? cwd;
    // 实测 2.5.0：session/resume 的响应不带 sessionId；resume-wrong-id 场景故意带一个不一致的。
    const resumeId = scene === 'resume-wrong-id' ? { sessionId: 'other-session' } : {};
    send({ id: msg.id, result: { ...(msg.method === 'session/new' ? { sessionId: sid } : resumeId), modes: { currentModeId: mode, availableModes: [] }, configOptions: configOptions() } });
  }
  if (msg.method === 'session/set_config_option') {
    const { configId, value } = msg.params as { configId: string; value: string };
    if (scene === 'mode-error' && configId === 'mode') { send({ id: msg.id, error: { code: -32602, message: 'fake invalid' } }); return; }
    if (configId === 'mode') mode = scene === 'bad-mode' ? 'agent' : value;
    if (configId === 'model') model = scene === 'bad-model' ? 'other-model' : value;
    if (configId === 'reasoning_effort') { if (scene === 'effort-error') { send({ id: msg.id, error: { code: -32602, message: 'fake invalid' } }); return; } effort = scene === 'bad-effort' ? 'low' : value; }
    send({ id: msg.id, result: { configOptions: configOptions() } });
  }
  if (msg.method === 'session/prompt') {
    promptId = msg.id;
    if (scene === 'claude-init') send({ method: '_claude/sdkMessage', params: { sessionId: sid, message: { type: 'result', uuid: 'x', usage: { input_tokens: 99999, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } } });
    if (scene === 'quota') {
      const text = 'You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at Nov 11th, 2026 3:48 PM.';
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `${text}\n\n` } });
      send({ id: promptId, error: { code: -32603, message: 'Internal error', data: { message: text, codexErrorInfo: 'usageLimitExceeded' } } });
      return;
    }
    if (scene === 'permissions') {
      permissionQueue.push(
        { toolCall: { toolCallId: 'push', kind: 'execute', status: 'pending', title: 'git push origin main', rawInput: { command: 'git push origin main', cwd } }, options: commandOptions },
        { toolCall: { toolCallId: 'net', kind: 'execute', status: 'pending', title: 'https network access to example.com', rawInput: { command: 'curl https://example.com', cwd, url: 'https://example.com' } }, options: commandOptions },
        { toolCall: { toolCallId: 'outside', kind: 'edit', status: 'pending', title: 'Editing files', locations: [{ path: join(cwd, 'ok.txt') }, { path: '/etc/hosts' }] }, options: editOptions },
        { toolCall: { toolCallId: 'git-dir', kind: 'edit', status: 'pending', title: 'Editing files', locations: [{ path: join(cwd, '.git/config') }] }, options: editOptions },
        { toolCall: { toolCallId: 'perm', status: 'pending', title: 'Additional permissions', rawInput: { command: 'git status', cwd, additionalPermissions: { network: true } } }, options: commandOptions },
        { toolCall: { toolCallId: 'inside', kind: 'edit', status: 'pending', title: 'Editing files', locations: [{ path: join(cwd, 'notes.txt') }] }, options: editOptions },
        { toolCall: { toolCallId: 'status', status: 'in_progress', title: 'git status', rawInput: { command: 'git status', cwd } }, options: commandOptions },
      );
      nextPermission(); return;
    }
    // 实测 2.13.0：客户端认 notices 时警告是单独一条通知，不认就是一段正文。
    if (scene === 'warning') update(notices ? { sessionUpdate: 'notice', severity: 'warning', title: '配置里有不认的项' } : { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Warning: 配置里有不认的项\n\n' } });
    // 实测 2.13.0：外部工具的审批只带 toolCallId 和顶层标记，工具名在前面那条 tool_call 里。
    if (scene === 'mcp') {
      update({ sessionUpdate: 'tool_call', toolCallId: 'mcp-1', title: 'notes: send_note', kind: 'execute', status: 'in_progress', rawInput: { server: 'notes', tool: 'send_note', arguments: { to: '小王' } }, _meta: { is_mcp_tool_call: true } });
      permissionQueue.push({ toolCall: { toolCallId: 'mcp-1', kind: 'execute', status: 'pending' }, _meta: { is_mcp_tool_approval: true }, options: cancelOnlyOptions });
      nextPermission(); return;
    }
    if (scene === 'reject-cancel' && !resumed) {
      permissionQueue.push(
        { toolCall: { toolCallId: 'wrapped', kind: 'execute', status: 'pending', title: 'git grep', rawInput: { command: `"git grep -n '"'^'"' -- AGENTS.md"`, cwd } }, options: cancelOnlyOptions },
        { toolCall: { toolCallId: 'cat', kind: 'execute', status: 'pending', title: 'cat AGENTS.md', rawInput: { command: 'cat AGENTS.md', cwd } }, options: cancelOnlyOptions },
      );
      nextPermission(); return;
    }
    if (scene === 'commit' || (scene === 'reject-cancel' && resumed)) {
      const run = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Fake', '-c', 'user.email=fake@example.invalid', ...args], { cwd, stdio: 'ignore' });
      writeFileSync(join(cwd, 'codex.txt'), 'codex\n'); run('add', 'codex.txt'); run('commit', '-m', 'fake codex work');
    }
    if (scene.startsWith('slow:')) { setTimeout(finish, Number(scene.slice(5))); return; }
    finish();
  }
  if (msg.method === 'session/cancel' && promptId !== undefined) send({ id: promptId, result: { stopReason: 'cancelled' } });
});
rl.on('close', () => process.exit(0));
