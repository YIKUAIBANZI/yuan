// 按 argv 里的剧本回话的 ACP 替身；收到的每一行按先后记下来。
/* global process, setTimeout */
import { appendFileSync, closeSync } from 'node:fs';
import { createInterface } from 'node:readline';
const spec = JSON.parse(process.argv[2]); const log = process.argv[3];
const send = (v) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...v }) + '\n');
const sid = 'sess-1'; let promptId;
const shaped = (kind) => ({ missing: {}, same: { sessionId: sid }, other: { sessionId: 'sess-2' }, empty: { sessionId: '' }, number: { sessionId: 7 }, null: { sessionId: null } })[kind];
createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line); appendFileSync(log, line + '\n');
  if (msg.method === 'initialize') send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: 'fake', version: '1' } } });
  if (msg.method === 'session/new') send({ id: msg.id, result: shaped(spec.session ?? 'same') });
  if (msg.method === 'session/resume') send(spec.refuse ? { id: msg.id, error: spec.refuse } : { id: msg.id, result: shaped(spec.session ?? 'missing') });
  if (msg.method === 'session/set_mode') send({ id: msg.id, result: {} });
  if (msg.method === 'session/cancel') setTimeout(() => send({ id: promptId, result: { stopReason: 'cancelled' } }), 40);
  if (msg.method !== 'session/prompt') return;
  promptId = msg.id;
  send({ method: '_claude/sdkMessage', params: { sessionId: sid, message: { type: 'system', subtype: 'init', permissionMode: spec.badInit ? 'acceptEdits' : 'default', tools: ['Read', 'Edit', 'Write', 'Bash', 'Glob', 'Grep', 'WebSearch', 'WebFetch', 'TodoWrite'], mcp_servers: [], model: 'm' } } });
  if (spec.after) setTimeout(() => {
    if (spec.after === 'hangup') closeSync(1);
    if (spec.after === 'exit') process.exit(3);
    if (spec.after === 'error') send({ id: promptId, error: { code: -32603, message: 'boom' } });
    if (spec.after === 'stop') send({ id: promptId, result: { stopReason: 'end_turn' } });
  }, spec.delay ?? 0);
  (spec.permissions ?? []).forEach((at, i) => setTimeout(() => send({ id: 100 + i, method: 'session/request_permission', params: { sessionId: sid, toolCall: { toolCallId: `c${i}`, title: 'x', kind: 'edit', status: 'pending' }, options: [{ optionId: 'once', name: 'a', kind: 'allow_once' }, { optionId: 'no', name: 'r', kind: 'reject_once' }] } }), at));
});
