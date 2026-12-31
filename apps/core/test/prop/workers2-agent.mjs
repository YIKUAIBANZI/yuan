// ACP 替身：照 argv 指的剧本文件起子进程、分块说话、按指定方式结束。
/* global process, setTimeout */
import { spawn } from 'node:child_process';
import { closeSync, existsSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const file = process.argv[2];
const send = (v, then) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...v }) + '\n', then);
const sid = 'sess-1'; let promptId; let spec = {};
const say = (text) => send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
const lines = () => existsSync(spec.pids) ? readFileSync(spec.pids, 'utf8').split('\n').filter(Boolean).length : 0;
function end() {
  if (spec.end === 'stop') send({ id: promptId, result: { stopReason: 'end_turn' } });
  if (spec.end === 'error') send({ id: promptId, error: { code: -32603, message: 'boom' } });
  if (spec.end === 'exit') send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '.' } } } }, () => process.exit(3));
  if (spec.end === 'hangup') closeSync(1);
}
function work() {
  for (const text of spec.chunks ?? []) say(text);
  if (!spec.pids) return end();
  // 孩子自己再起一个孙子；忽略信号的设置由孙子继承。
  // Git Bash 的 $$ 是它自己的编号，系统认的在 /proc 里。
  const pid = 'pid() { cat /proc/$1/winpid 2>/dev/null || echo $1; }; ';
  spawn(spec.sh, ['-c', `${pid}${spec.ignoreTerm ? "trap '' TERM; " : ''}pid $$ >> "$0"; ${spec.depth > 1 ? 'sleep 30 & pid $! >> "$0"; wait' : 'exec sleep 30'}`, spec.pids], { stdio: 'ignore' });
  const wait = () => lines() >= spec.depth ? end() : setTimeout(wait, 5);
  wait();
}
createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: 'fake', version: '1' } } });
  if (msg.method === 'session/new') send({ id: msg.id, result: { sessionId: sid } });
  if (msg.method === 'session/resume') send({ id: msg.id, result: {} });
  if (msg.method === 'session/set_mode') send({ id: msg.id, result: {} });
  if (msg.method === 'session/cancel' && spec.cancel !== 'ignore') send({ id: promptId, result: { stopReason: 'cancelled' } });
  if (msg.method !== 'session/prompt') return;
  promptId = msg.id; spec = JSON.parse(readFileSync(file, 'utf8'));
  send({ method: '_claude/sdkMessage', params: { sessionId: sid, message: { type: 'system', subtype: 'init', permissionMode: 'default', tools: ['Read', 'Edit', 'Write', 'Bash', 'Glob', 'Grep', 'WebSearch', 'WebFetch', 'TodoWrite'], mcp_servers: [], model: 'm' } } });
  work();
});
