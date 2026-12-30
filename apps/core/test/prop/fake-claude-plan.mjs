// 按话里带的剧本回话的假 claude：性质测试要任意正文、任意分块、任意结局，固定剧本的替身给不了。
// 剧本写在用户消息里：⟦{json}⟧。开关照真 CLI：没带 --include-partial-messages 就没有逐字事件，没带 --replay-user-messages 就不回显。
import process from 'node:process';
import { appendFileSync } from 'node:fs';
import { setTimeout } from 'node:timers';

const argv = process.argv.slice(2);
if (argv.includes('auth')) { process.stdout.write(JSON.stringify({ loggedIn: true })); process.exit(0); }
const logFile = argv.find((a) => a.startsWith('--log='))?.slice(6);
const log = (entry) => { if (logFile) appendFileSync(logFile, JSON.stringify({ pid: process.pid, ...entry }) + '\n'); };
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n');
// 只按 \n 切行：readline 把正文里的 U+2028 也当换行。
const onLines = (take) => { let rest = ''; process.stdin.setEncoding('utf8').on('data', (c) => { const lines = (rest + c).split('\n'); rest = lines.pop(); lines.forEach(take); }).on('end', () => process.exit(0)); };
const resume = argv.includes('--resume') ? argv[argv.indexOf('--resume') + 1] : null;
const session = resume ?? 'session-' + process.pid;
log({ start: true, resume });
const stream = (event) => { if (argv.includes('--include-partial-messages')) send({ type: 'stream_event', event }); };
const assistant = (text, extra = {}) => send({ type: 'assistant', session_id: session, ...extra, message: { content: [{ type: 'text', text }] } });
const say = (chunks) => {
  stream({ type: 'message_start' });
  for (const text of chunks) stream({ type: 'content_block_delta', delta: { type: 'text_delta', text } });
  stream({ type: 'message_stop' });
  assistant(chunks.join(''));
};
const result = (extra = {}) => send({ type: 'result', subtype: 'success', is_error: false, session_id: session, usage: { input_tokens: 1, output_tokens: 1 }, ...extra });
const replay = (m) => { if (argv.includes('--replay-user-messages')) send({ type: 'user', message: m.message, session_id: session, isReplay: true }); };
const textOf = (m) => typeof m.message.content === 'string' ? m.message.content : m.message.content.map((c) => c.text ?? '').join('');

let listed, waiting, permit;
const queued = [];
function turn(m) {
  const plan = JSON.parse([...textOf(m).matchAll(/⟦(.*?)⟧/gs)].at(-1)[1]);
  log({ turn: true });
  send({ type: 'system', subtype: 'init', session_id: session });
  if (plan.mode !== 'quota-unreplayed') replay(m);
  if (plan.mode === 'say') { for (const chunks of plan.messages) say(chunks); result({ result: plan.messages.at(-1).join('') }); }
  else if (plan.mode === 'info') { const out = JSON.stringify({ pid: process.pid, resume, tools: listed }); say([out]); result({ result: out }); }
  else if (plan.mode === 'error') result({ is_error: true, subtype: 'error_during_execution', result: plan.text ?? '出错了' });
  else if (plan.mode === 'ratelimit') { send({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected' } }); result({ is_error: true, subtype: 'error_during_execution', result: 'ratelimit' }); }
  // 供应商的报错混进成功的回话：经哪几种帧过来由剧本定。
  else if (plan.mode === 'provider' || plan.mode === 'quota-unreplayed') {
    if (plan.frame === 'assistant') assistant(plan.chunks.join(''), { error: 'rate_limit' });
    if (plan.frame === 'stream') say(plan.chunks);
    result({ result: plan.chunks.join('') });
  } else if (plan.mode === 'steer') {
    waiting = { plan, got: [] };
    stream({ type: 'message_start' }); stream({ type: 'content_block_delta', delta: { type: 'text_delta', text: plan.first } });
  } else if (plan.mode === 'permit') {
    permit = true;
    send({ type: 'control_request', request_id: 'permit', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: plan.command } } });
  }
}
// 前 absorb 条插话并进当前这轮（只出一个 result），其余每条各起一轮。
function steered() {
  const { plan, got } = waiting; waiting = undefined;
  got.slice(0, plan.absorb).forEach(replay);
  stream({ type: 'message_stop' }); result();
  got.slice(plan.absorb).forEach((m, i) => setTimeout(() => { replay(m); say([`〔${plan.absorb + i}〕`]); result(); }, 15 * (i + 1)));
}

onLines((line) => {
  const m = JSON.parse(line);
  if (m.type === 'control_request' && m.request.subtype === 'initialize') {
    send({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { models: [] } } });
    // 真 claude 起进程时拉一次工具清单，之后不再拉。
    send({ type: 'control_request', request_id: 'list', request: { subtype: 'mcp_message', server_name: 'yuan', message: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} } } });
  } else if (m.type === 'control_response') {
    if (m.response.request_id === 'list') { listed = m.response.response.mcp_response.result.tools.map((t) => t.name); queued.splice(0).forEach(turn); }
    else if (permit) { permit = false; say(['好']); result({ result: '好' }); }
  } else if (m.type === 'user') {
    if (waiting) { waiting.got.push(m); if (waiting.got.length === waiting.plan.expect) steered(); }
    else if (!listed) queued.push(m); else turn(m);
  }
});
