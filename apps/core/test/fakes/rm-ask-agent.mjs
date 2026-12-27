// 最小 ACP 替身：prompt 后先 init，再请求一次 Bash「rm report.txt」权限，等回话后收尾，把权限结果记到日志。
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import process from 'node:process';
const [log] = process.argv.slice(2);
const send = (v) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...v }) + '\n');
let promptId; let allowSkip = false; let setMode = 'default';
createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (!msg.method) {
    appendFileSync(log, JSON.stringify({ permission_result: msg.result }) + '\n');
    send({ method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '处理完了' } } } });
    send({ id: promptId, result: { stopReason: 'end_turn' } });
    return;
  }
  if (msg.method === 'initialize') send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: 'fake', version: '1' } } });
  if (msg.method === 'session/new') {
    allowSkip = msg.params?._meta?.claudeCode?.options?.allowDangerouslySkipPermissions === true;
    send({ id: msg.id, result: { sessionId: 's' } });
  }
  if (msg.method === 'session/set_mode') { setMode = String(msg.params?.modeId ?? 'default'); send({ id: msg.id, result: {} }); }
  if (msg.method === 'session/prompt') {
    promptId = msg.id;
    send({ method: '_claude/sdkMessage', params: { sessionId: 's', message: { type: 'system', subtype: 'init', permissionMode: allowSkip && setMode === 'bypassPermissions' ? 'bypassPermissions' : 'default', tools: ['Read', 'Edit', 'Write', 'Bash', 'Glob', 'Grep', 'WebSearch', 'WebFetch', 'TodoWrite'], mcp_servers: [], model: 'fake-default' } } });
    send({ id: 777, method: 'session/request_permission', params: { sessionId: 's', toolCall: { toolCallId: 'call-rm', title: 'Bash', kind: 'execute', status: 'pending', name: 'Bash', rawInput: { command: 'rm report.txt' } },
      options: [{ optionId: 'once', name: 'Allow once', kind: 'allow_once' }, { optionId: 'reject', name: 'Reject once', kind: 'reject_once' }] } });
  }
  if (msg.method === 'session/cancel') send({ id: promptId, result: { stopReason: 'cancelled' } });
});
