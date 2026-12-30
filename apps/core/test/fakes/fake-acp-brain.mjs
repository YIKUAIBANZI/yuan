// 前台大脑 ACP 那条路的替身：手写 JSON-RPC，按 claude-agent-acp 的形状回。
// 每轮看用户消息最后一行决定剧本：tool / perm / slow / hang / ratelimit / authfail / crash / big，其余照常回话。
// --mode=image 时 initialize 报 promptCapabilities.image，表示收图；http 报 mcpCapabilities.http；bare 不报模型选项；usage 每轮报 usage_update。
// 给的 MCP 是 stdio 的（通用 agent 没报 http 时）就起那个桥，逐行收发。
import process from 'node:process';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const arg = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const say = arg('say'); const logFile = arg('log'); const mode = arg('mode') ?? ''; const authFile = arg('auth-file');
const record = (entry) => { if (logFile) appendFileSync(logFile, JSON.stringify({ pid: process.pid, ...entry }) + '\n'); };
record({ method: 'spawn', env: Object.keys(process.env) });
if (mode === 'preinit') process.exit(1);

const write = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
const notify = (method, params) => write({ method, params });
let nextId = 1000; const waiting = new Map();
const ask = (method, params) => new Promise((resolve) => { const id = nextId++; waiting.set(id, resolve); write({ id, method, params }); });
const efforts = { sonnet: ['default', 'low', 'high'], opus: ['default', 'high'] };
const config = (s) => [
  { type: 'select', id: 'model', name: 'Model', category: 'model', currentValue: s.model,
    options: [{ value: 'sonnet', name: 'Sonnet' }, { group: 'big', name: 'Big', options: [{ value: 'opus', name: 'Opus' }] }] },
  { type: 'select', id: 'effort', name: 'Effort', category: 'thought_level', currentValue: s.effort,
    options: efforts[s.model].map((v) => ({ value: v, name: v })) },
];
const sessions = new Map(); let count = 0; let cancel;
const open = (id, params) => { const s = { model: 'sonnet', effort: 'default', mcp: params.mcpServers[0] }; sessions.set(id, s); return s; };
const chunk = (sessionId, text) => notify('session/update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } });

async function mcp(s, method, params, id) {
  if (s.mcp.command) return stdio(s, { jsonrpc: '2.0', ...(id !== undefined && { id }), method, params });
  const res = await globalThis.fetch(s.mcp.url, { method: 'POST', headers: { 'content-type': 'application/json', ...Object.fromEntries(s.mcp.headers.map((h) => [h.name, h.value])) },
    body: JSON.stringify({ jsonrpc: '2.0', ...(id !== undefined && { id }), method, params }) });
  return res.status === 200 ? res.json() : { status: res.status };
}

function stdio(s, body) {
  if (!s.bridge) {
    const child = spawn(s.mcp.command, s.mcp.args, { env: { ...process.env, ...Object.fromEntries(s.mcp.env.map((e) => [e.name, e.value])) }, stdio: ['pipe', 'pipe', 'inherit'] });
    const replies = new Map();
    createInterface({ input: child.stdout }).on('line', (l) => { const m = JSON.parse(l); replies.get(m.id)?.(m); });
    s.bridge = { child, replies };
  }
  s.bridge.child.stdin.write(JSON.stringify(body) + '\n');
  return body.id === undefined ? Promise.resolve({}) : new Promise((resolve) => s.bridge.replies.set(body.id, resolve));
}

// --mode=usage-cmd / no-usage-cmd 学 Antigravity：session/new 后推命令表，有 usage 的会把 /usage 回成额度 Markdown。
const USAGE_MD = `### Session Usage
- **Session total:** data not available yet

### Quota Limits
- **Gemini Models**
  *(Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Hydrogen)*
  - **Weekly Limit Remaining:** 56% remaining (resets Dec 14, 2026, 14:53 UTC)
  - **Five Hour Limit Remaining:** 91% remaining (resets Dec 08, 2026, 17:35 UTC)
- **Claude and GPT models**
  *(Models within this group: Claude Opus 5.5, Claude Sonnet 5.5)*
  - **Weekly Limit Remaining:** 50% remaining (resets Dec 14, 2026, 19:25 UTC)
  - **Five Hour Limit Remaining:** 100% remaining
`;
async function prompt(params) {
  const { sessionId } = params; const s = sessions.get(sessionId);
  const text = params.prompt[0].text; const last = text.trim().split('\n').at(-1);
  record({ method: 'session/prompt', sessionId, text, prompt: params.prompt });
  if (mode === 'usage-cmd' && text === '/usage') { chunk(sessionId, USAGE_MD); return { stopReason: 'end_turn' }; }
  if (last === 'crash') process.exit(1);
  // --say=<编码过的正文>：不管问什么都把这段逐字流出来，学 Antigravity 把报错当正文发。
  if (say) { for (const c of decodeURIComponent(say)) chunk(sessionId, c); return { stopReason: 'end_turn' }; }
  if (last === 'ratelimit') throw { code: -32603, message: 'Internal error', data: { errorKind: 'rate_limit' } };
  if (last === 'authfail') throw { code: -32000, message: 'Authentication required' };
  notify('_claude/sdkMessage', { sessionId, message: { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', utilization: 0.4, resetsAt: 1_800_000_000 } } });
  for (const id of ['msg-1', 'msg-1', 'msg-2']) notify('_claude/sdkMessage', { sessionId, message: { type: 'assistant',
    message: { id, usage: { input_tokens: 3, cache_read_input_tokens: id === 'msg-2' ? 200 : 100, cache_creation_input_tokens: 10 } } } });
  notify('session/update', { sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '想' } } });
  // 末行 compact / compact-pending / compact-failed：agent 自己压缩会话，分别报完成、只报进行中、报失败。
  if (last.startsWith('compact')) {
    const update = (status) => notify('session/update', { sessionId, update: { sessionUpdate: 'compaction_update', compactionId: 'c1', status } });
    update('in_progress');
    if (last === 'compact') update('completed'); else if (last === 'compact-failed') update('failed');
  }
  // --mode=usage 学 codex-acp：每次请求报一次会话上下文占用；「big」那轮报一个超过换会话线的数。
  if (mode === 'usage') notify('session/update', { sessionId, update: { sessionUpdate: 'usage_update', used: last === 'big' ? 101_000 : 5_000, size: 258_400 } });
  if (last === 'quota') {
    const list = await mcp(s, 'tools/list', {}, 1);
    const call = await mcp(s, 'tools/call', { name: 'mcp__yuan__get_quota', arguments: {} }, 2);
    record({ method: 'quota-mcp', list: list.result, call: call.result });
    chunk(sessionId, call.result.content[0].text);
  } else if (last === 'tool') {
    const unauth = s.mcp.url ? await globalThis.fetch(s.mcp.url, { method: 'POST', body: '{}' }) : {};
    const init = await mcp(s, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake', version: '1' } }, 1);
    await mcp(s, 'notifications/initialized', {});
    const list = await mcp(s, 'tools/list', {}, 2);
    notify('session/update', { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'mcp__yuan__echo', kind: 'other', status: 'pending' } });
    const call = await mcp(s, 'tools/call', { name: 'echo', arguments: { text: '工具输入' } }, 3);
    record({ method: 'mcp', unauth: unauth.status, init: init.result, list: list.result, call: call.result });
    chunk(sessionId, `工具说：${call.result.content[0].text}`);
  } else if (last === 'perm') {
    const r = await ask('session/request_permission', { sessionId, toolCall: { toolCallId: 'c2', title: 'Bash', kind: 'execute', rawInput: { command: 'ls -la' } },
      options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }] });
    chunk(sessionId, `权限：${r.outcome.optionId ?? r.outcome.outcome}`);
  } else if (last === 'slow' || last === 'hang') {
    chunk(sessionId, '慢慢说');
    await new Promise((resolve) => { cancel = resolve; });
    if (last === 'hang') await new Promise(() => {});
    return { stopReason: 'cancelled' };
  } else {
    chunk(sessionId, '你好，'); chunk(sessionId, 'Banz。');
  }
  return { stopReason: 'end_turn', usage: { totalTokens: 17, inputTokens: 4, outputTokens: 2, cachedReadTokens: 10, cachedWriteTokens: 1 } };
}

const handlers = {
  initialize: (p) => {
    const authMethods = mode === 'auth-methods'
      ? [
        { id: 'oauth-personal', name: 'Log in with Google', description: 'Log in with your Google account' },
        { id: 'slow-oauth', name: 'Slow Google OAuth', description: 'Simulates browser wait' },
        { id: 'api-key', name: 'Gemini API key', description: 'Needs GEMINI_API_KEY' },
        ...(p?.clientCapabilities?.auth?.terminal ? [{ id: 'tui', type: 'terminal', name: 'Terminal login', args: ['--login'], env: { ACP_LOGIN: '1' } }] : []),
      ]
      : [];
    return { protocolVersion: 1, agentCapabilities: { loadSession: true, ...(mode === 'image' && { promptCapabilities: { image: true } }),
      ...(mode === 'http' && { mcpCapabilities: { http: true } }),
      sessionCapabilities: mode === 'nosys' ? {} : { resume: {}, systemPrompt: { mode: { override: {} } } } }, authMethods };
  },
  authenticate: async (p) => {
    if (p.methodId === 'api-key') throw { code: -32000, message: 'Auth failed', data: { message: 'GEMINI_API_KEY not set' } };
    if (p.methodId === 'slow-oauth') await new Promise((r) => globalThis.setTimeout(r, 900));
    if (authFile) writeFileSync(authFile, 'ok');
    return {};
  },
  'session/new': (p) => {
    if (mode === 'auth' || (mode === 'auth-methods' && (!authFile || !existsSync(authFile)))) {
      throw { code: -32000, message: 'Authentication required', data: { message: 'No authentication method selected' } };
    }
    const id = `s-${process.pid}-${++count}`; const s = open(id, p);
    if (mode === 'usage-cmd' || mode === 'no-usage-cmd') {
      const names = mode === 'usage-cmd' ? ['help', 'usage'] : ['help'];
      globalThis.setTimeout(() => notify('session/update', { sessionId: id, update: { sessionUpdate: 'available_commands_update', availableCommands: names.map((name) => ({ name, description: name })) } }), 30);
    }
    return { sessionId: id, ...(mode !== 'bare' && { configOptions: config(s) }) };
  },
  'session/resume': (p) => {
    if (mode === 'forget') throw { code: -32002, message: 'Resource not found' };
    return { configOptions: config(open(p.sessionId, p)) };
  },
  'session/set_config_option': (p) => {
    if (mode === 'partial-model' && p.configId === 'model' && p.value === 'opus') throw { code: -32602, message: 'Model not available on this tier' };
    const s = sessions.get(p.sessionId);
    if (p.configId === 'model') { s.model = p.value; if (!efforts[s.model].includes(s.effort)) s.effort = 'default'; } else s.effort = p.value;
    return { configOptions: config(s) };
  },
  'session/prompt': prompt,
};

createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'session/cancel') { record({ method: 'session/cancel' }); cancel?.(); return; }
  if (m.method === undefined) { waiting.get(m.id)?.(m.result); return; }
  if (m.method !== 'session/prompt') record({ method: m.method, params: m.params });
  Promise.resolve().then(() => handlers[m.method](m.params)).then(
    (result) => write({ id: m.id, result }),
    (error) => write({ id: m.id, error }));
});
