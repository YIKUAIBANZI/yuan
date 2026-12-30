import process from 'node:process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout, setInterval } from 'node:timers';

const argv = process.argv.slice(2);
const scenario = argv.find((s) => s.startsWith('--scenario='))?.split('=')[1] ?? 'normal';
const logDir = argv.find((s) => s.startsWith('--log-dir='))?.slice('--log-dir='.length);
if (argv.includes('--version')) { process.stdout.write('2.1.140 (Claude Code)\n'); process.exit(0); }
if (argv.includes('auth') && logDir) process.chdir(logDir);
const log = (entry) => appendFileSync(join(process.cwd(), 'fake-log.jsonl'), JSON.stringify(entry) + '\n');
log({ argv, env: Object.keys(process.env), pid: process.pid });
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n');
if (argv.includes('auth')) { process.stdout.write(JSON.stringify({ loggedIn: scenario !== 'auth', email: 'banz@example.test', subscriptionType: 'max' })); process.exit(0); }
if (scenario === 'preinit') process.exit(1);
// -p 一次性问答：整段标准输入是正文，系统提示在文件里，用完就被删，所以这里读出来记下。
if (argv.includes('-p')) {
  const body = readFileSync(0, 'utf8');
  log({ once: { body, system: readFileSync(argv[argv.indexOf('--system-prompt-file') + 1], 'utf8') } });
  if (scenario === 'once-garbage') process.stdout.write('不是 JSON');
  else if (scenario === 'once-error') send({ type: 'result', subtype: 'error_during_execution', is_error: true, usage: {} });
  else if (scenario === 'once-fenced') send({ type: 'result', subtype: 'success', is_error: false, result: '```json\n{"ok":true}\n```', usage: { input_tokens: 4, output_tokens: 2 } });
  else send({ type: 'result', subtype: 'success', is_error: false, result: '整理好了', usage: { input_tokens: 4, output_tokens: 2, cache_read_input_tokens: 1, cache_creation_input_tokens: 1 } });
  process.exit(0);
}
const session = argv.includes('--resume') ? argv[argv.indexOf('--resume') + 1] : 'session-' + process.pid;
// 真 claude 不带 --include-partial-messages 就不发逐字事件，替身照做，漏了参数单测会红。
const stream = (event) => { if (argv.includes('--include-partial-messages')) send({ type: 'stream_event', event }); };
// 真 claude 的 message_start 带这次请求的输入用量；没给 usage 的剧本照旧不带。
const start = (usage) => stream({ type: 'message_start', ...(usage && { message: { usage } }) });
const text = (value) => stream({ type: 'content_block_delta', delta: { type: 'text_delta', text: value } });
const end = () => stream({ type: 'message_stop' });
// 真 claude 一次只跑一轮：轮中到的话先排着，这轮 result 出了把排着的几条并成下一轮；absorb 剧本里工具回来时把排着的话并进当前轮。
let busy = false; const queued = [];
const result = (extra = {}) => {
  send({ type: 'result', subtype: 'success', is_error: false, session_id: session,
    usage: { input_tokens: 4, output_tokens: 2, cache_read_input_tokens: 1, cache_creation_input_tokens: 1 }, ...extra });
  busy = false; flush();
};
// 真 claude 带 --replay-user-messages 才在吃进一条 stdin 的 user 消息时回显它，替身照做。
const replay = (m) => { if (argv.includes('--replay-user-messages')) send({ type: 'user', message: m.message, session_id: session, uuid: randomUUID(), timestamp: new Date().toISOString(), isReplay: true }); };
const flush = () => { if (queued.length) turn(queued.splice(0)); };
// 并成一轮的几条：都带 uuid 才逐条回显，不带就只回显并好的那一条；内置命令它自己处理，从不回显。
const replayBatch = (batch) => {
  const said = batch.filter((m) => !/^\/(?:help|clear|compact)\b/.test(m.message.content));
  if (said.length > 1 && !said.every((m) => m.uuid)) replay({ message: { role: 'user', content: said.map((m) => m.message.content).join('\n') } });
  else said.forEach(replay);
};
const say = (value) => { start(); text(value); end(); };
const request = (id, method, params = {}) => send({ type: 'control_request', request_id: 'req-' + id,
  request: { subtype: 'mcp_message', server_name: 'yuan', message: { jsonrpc: '2.0', id, method, params } } });
const SAYS = { 'says-401': '验签不过回 401，不要跳到 /login', 'says-ratelimit': '调用方要处理 rate limit 的情况', 'says-noconv': '报错 No conversation found 是说会话没了' };
let users = 0; let initId; let initialized = false;
const models = () => {
  send({ type: 'control_response', response: { subtype: 'success', request_id: initId,
  response: { models: logDir && existsSync(join(logDir, 'models.json')) ? JSON.parse(readFileSync(join(logDir, 'models.json'), 'utf8')) : scenario === 'three-models'
    ? ['opus', 'sonnet', 'haiku'].map((value) => ({ value, displayName: value[0].toUpperCase() + value.slice(1), supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high'] }))
    : [{ value: 'fake-model', displayName: '假模型', supportsEffort: true, supportedEffortLevels: ['low', 'high'] },
      { value: 'simple', displayName: '简单', supportsEffort: false }] } } });
  initialized = true;
  flush();
};
const lines = createInterface({ input: process.stdin });
lines.on('line', (line) => {
  log({ stdin: line });
  const m = JSON.parse(line);
  if (m.type === 'control_request' && m.request.subtype === 'initialize') {
    initId = m.request_id;
    if (scenario === 'models-mcp') request(2, 'tools/list'); else models();
  } else if (m.type === 'control_request' && m.request.subtype === 'get_usage') {
    // 形状抄自 2.1.330 的真回话，只留用得上的键和一个不认得的。
    const at = (hours) => new Date(Date.now() + hours * 3600_000).toISOString().replace('Z', '+00:00');
    send({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { rate_limits_available: scenario !== 'no-plan', rate_limits: scenario === 'no-plan' ? null
      : { five_hour: { utilization: 15, resets_at: at(4) }, seven_day: { utilization: 36, resets_at: at(120) }, seven_day_opus: null, extra_usage: { is_enabled: false, utilization: 0 } } } } });
  } else if (m.type === 'control_request' && m.request.subtype === 'interrupt') {
    if (scenario === 'hang') return;
    end(); result(); if (scenario === 'stop') setTimeout(() => process.exit(0), 10);
  } else if (m.type === 'user') {
    // 初始化期间来的话先排队：MCP 清单回来了才开始模型轮。
    if (!initialized || busy) queued.push(m); else turn([m]);
  } else if (m.type === 'control_response') {
    if (scenario === 'models-mcp' && m.response.request_id === 'req-2') models();
    if (m.response.request_id === 'req-4') {
      if (scenario === 'absorb') for (const q of queued.splice(0)) replay(q);
      say(m.response.response.mcp_response.result.content[0].text); result();
    }
    if (m.response.request_id === 'permit') { say(m.response.response.behavior); result(); }
  }
});
function turn(batch) {
  busy = true; users++; if (scenario !== 'quota-unreplayed') replayBatch(batch);
  if ((scenario === 'resume-missing' && argv.includes('--resume') && !existsSync(join(process.cwd(), 'missing-once'))) || scenario === 'resume-always-missing') {
    writeFileSync(join(process.cwd(), 'missing-once'), '1');
    result({ is_error: true, subtype: 'error_during_execution', result: 'No conversation found with session ID' }); return;
  }
  if (scenario === 'resume-stderr' && argv.includes('--resume')) { process.stderr.write('No conversation found'); process.exit(1); }
  send({ type: 'system', subtype: 'init', session_id: session });
  // 真 claude 自动压缩时在回复前发这一条；只压第一轮。
  if ((scenario === 'compact' || scenario === 'compact-steer') && users === 1) {
    send({ type: 'system', subtype: 'compact_boundary', session_id: session, compact_metadata: { trigger: 'auto', pre_tokens: 160000, post_tokens: 12000, duration_ms: 3000 } });
    // 压缩后 CLI 自己插一条续写提示：也是 user 消息，但带 isSynthetic、不带 isReplay。
    send({ type: 'user', isSynthetic: true, session_id: session, uuid: randomUUID(), message: { role: 'user', content: 'This session is being continued from a previous conversation that ran out of context.' } });
  }
  if (['ratelimit', 'auth', 'error'].includes(scenario)) {
    if (scenario === 'ratelimit') send({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected' } });
    result({ is_error: true, subtype: 'error_during_execution', result: scenario === 'auth' ? 'Invalid API key 401' : scenario }); return;
  }
  // 截图里的供应商提示：CLI 也可能包在 success 结果里，甚至只有非流式 assistant 消息。
  if (['quota-success', 'quota-assistant', 'quota-result', 'quota-unreplayed', 'network-success'].includes(scenario)) {
    const error = scenario === 'network-success' ? 'API Error: Connection error.'
      : 'Usage Limit Reached\nYou have reached your current quota for this period. Your limit will reset in 2 days, 18 hours.';
    if (scenario === 'quota-assistant') send({ type: 'assistant', error: 'rate_limit', message: { content: [{ type: 'text', text: error }] } });
    else if (scenario !== 'quota-result') { start(); for (const char of error) text(char); end(); }
    result({ result: error }); return;
  }
  // 成功的一轮，正文恰好提到报错常见词；真 claude 的 result 字段就是这段正文。
  if (SAYS[scenario]) { say(SAYS[scenario]); result({ result: SAYS[scenario] }); return; }
  if (scenario === 'tool') {
    request(1, 'initialize', { protocolVersion: '2024-11-05' });
    send({ type: 'control_request', request_id: 'notify', request: { subtype: 'mcp_message', server_name: 'yuan', message: { method: 'notifications/initialized' } } });
    request(2, 'tools/list'); request(3, 'unknown');
    request(4, 'tools/call', { name: 'mcp__yuan__echo', arguments: { text: '工具输入' } }); return;
  }
  // absorb：先调工具，工具执行中收到的插话在工具回来后被并进这一轮，整轮只出一个 result。
  if (scenario === 'absorb') { start(); end(); request(4, 'tools/call', { name: 'mcp__yuan__echo', arguments: { text: '工具输入' } }); return; }
  if (scenario === 'permission') {
    send({ type: 'control_request', request_id: 'permit', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'echo ' + 'a'.repeat(600) } } }); return;
  }
  if (scenario === 'requests') {
    // 一轮三次模型请求，总输入（未命中+缓存读+缓存写）100、300、200。
    const u = (miss, read, write) => ({ input_tokens: miss, cache_read_input_tokens: read, cache_creation_input_tokens: write, output_tokens: 1 });
    start(u(10, 80, 10)); text('你好'); end(); start(u(20, 250, 30)); text('，Banz。'); end(); start(u(200, 0, 0)); text('收到。'); end(); result(); return;
  }
  start(); text('你好'); stream({ type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'thinking' } });
  if (scenario === 'crash') process.exit(1);
  if (scenario === 'stop' || scenario === 'hang') { setInterval(() => text('。'), 100); return; }
  const steered = scenario === 'steer' || scenario === 'compact-steer';
  if (steered && users === 1) { end(); setTimeout(() => result(), 80); return; }
  if (steered) { end(); setTimeout(() => result(), 160); return; }
  // quota：真 claude 每轮发 rate_limit_event，各窗口的读数在 unifiedWindows 里，utilization 是 0..1（形状录自 2.1.330）。
  if (scenario === 'quota') send({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', resetsAt: 1795000000, rateLimitType: 'five_hour', unifiedWindows: { five_hour: { utilization: 0.42, resetsAt: 1795000000, status: 'allowed' } } } });
  text('，Banz。'); end(); say('收到。'); result();
}
lines.on('close', () => process.exit(0));
