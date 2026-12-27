#!/usr/bin/env node
// 假 pi：按 pi 1.4 RPC 文档（rpc.md / rpc-commands.md / json.md）的形状回包、出事件。
// 带 -e 就真去加载那个扩展文件，工具调用走扩展→元的工具端点，和真 pi 一条路。
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

const argv = process.argv.slice(2);
const flag = (name) => { const i = argv.indexOf(name); return i < 0 ? undefined : argv[i + 1]; };
const scenario = argv.find((a) => a.startsWith('--scenario='))?.slice('--scenario='.length) ?? 'normal';
const logFile = join(process.cwd(), 'fake-log.jsonl');
const log = (entry) => appendFileSync(logFile, `${JSON.stringify(entry)}\n`);
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const respond = (id, command, data, error) => send({ id, type: 'response', command, success: !error, ...(data && { data }), ...(error && { error }) });
log({ argv, env: Object.keys(process.env), pid: process.pid });

if (scenario === 'preinit') { process.stderr.write('boom: 起不来\n'); process.exit(1); }

const sessionDir = flag('--session-dir'); const sessionId = flag('--session-id');
const sessionFile = sessionDir && sessionId ? join(sessionDir, `${sessionId}.jsonl`) : undefined;
const messageCount = () => sessionFile && existsSync(sessionFile) ? readFileSync(sessionFile, 'utf8').trim().split('\n').length : 0;
const remember = (role, text) => { if (!sessionFile) return; mkdirSync(sessionDir, { recursive: true }); appendFileSync(sessionFile, `${JSON.stringify({ role, text })}\n`); };

const tools = new Map();
const extension = flag('-e');
if (extension) await (await import(pathToFileURL(extension).href)).default({ registerTool: (t) => tools.set(t.name, t) });

const usage = { input: 4, output: 2, cacheRead: 1, cacheWrite: 1, totalTokens: 8, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const update = (type, delta) => send({ type: 'message_update', usage, assistantMessageEvent: { type, contentIndex: 0, ...(delta !== undefined && { delta }) } });
const start = () => send({ type: 'message_start', message: { role: 'assistant', content: [], stopReason: 'pending' } });
const end = (text, stopReason = 'stop', extra = {}) => send({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }], stopReason, usage, ...extra } });
const assistant = (text) => { start(); update('thinking_delta', '想'); const half = Math.ceil(text.length / 2); update('text_delta', text.slice(0, half)); update('text_delta', text.slice(half)); end(text); remember('assistant', text); };
const settle = (aborted = false) => { send({ type: 'turn_end' }); send({ type: 'agent_end', messages: [], willRetry: false }); send({ type: 'agent_settled', aborted }); };

let steered; let aborting;
const waitSteer = () => new Promise((r) => { steered = r; });

async function prompt(id, message) {
  if (scenario === 'nokey') { respond(id, 'prompt', undefined, 'No API key found for "fake".'); return; }
  respond(id, 'prompt', { disposition: 'started' });
  remember('user', message);
  send({ type: 'agent_start' }); send({ type: 'turn_start' });
  send({ type: 'message_start', message: { role: 'user', content: message } }); send({ type: 'message_end', message: { role: 'user', content: message } });
  if (scenario === 'tool') {
    start(); update('toolcall_start'); update('toolcall_delta', '{"text":'); end('', 'toolUse');
    send({ type: 'tool_execution_start', toolCallId: 'call-1', toolName: 'echo', args: { text: '回声来了' } });
    let result; let isError = false;
    try { result = await tools.get('echo').execute('call-1', { text: '回声来了' }); } catch (e) { isError = true; result = { content: [{ type: 'text', text: e.message }] }; }
    log({ tool: { isError, text: result.content[0].text } });
    send({ type: 'tool_execution_end', toolCallId: 'call-1', toolName: 'echo', result, isError });
    assistant('收到。'); settle(); return;
  }
  if (scenario === 'stop' || scenario === 'hang') {
    start(); update('text_delta', '想一想');
    aborting = () => { end('想一想', 'aborted'); settle(true); };
    return;
  }
  if (scenario === 'steer' || scenario === 'steer-reject') {
    start(); update('text_delta', '先说一半'); await waitSteer(); end('先说一半');
    assistant('收到插话'); settle(); return;
  }
  if (scenario === 'crash') { start(); update('text_delta', '说到一半'); process.stderr.write('segfault\n'); process.exit(1); }
  if (scenario === 'ratelimit') { start(); end('', 'error', { errorMessage: '429 Too Many Requests: rate limit exceeded' }); settle(); return; }
  if (scenario === 'retry') {
    start(); end('', 'error', { errorMessage: '529 overloaded' });
    send({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 10, errorMessage: '529 overloaded' });
    assistant('重试好了。'); send({ type: 'auto_retry_end', success: true, attempt: 2 }); settle(); return;
  }
  assistant('你好，Banz。'); settle();
}

createInterface({ input: process.stdin }).on('line', (line) => {
  log({ stdin: line });
  const m = JSON.parse(line);
  if (m.type === 'get_state') respond(m.id, 'get_state', { sessionId, messageCount: messageCount(), isStreaming: false, pendingMessageCount: 0 });
  else if (m.type === 'get_available_models') respond(m.id, 'get_available_models', { models: scenario === 'nomodels' ? [] : [
    { id: 'fast', name: 'Fast', api: 'openai-completions', provider: 'fake', baseUrl: 'http://127.0.0.1', reasoning: false, input: ['text'], contextWindow: 1000, maxTokens: 100, cost: usage.cost },
    { id: 'deep', name: 'Deep', api: 'anthropic-messages', provider: 'fake', baseUrl: 'http://127.0.0.1', reasoning: true, thinkingLevelMap: { xhigh: 'xhigh' }, input: ['text', 'image'], contextWindow: 1000, maxTokens: 100, cost: usage.cost },
  ] });
  else if (m.type === 'prompt') void prompt(m.id, m.message);
  else if (m.type === 'steer') {
    if (scenario === 'steer-reject') respond(m.id, 'steer', undefined, 'Agent is not streaming');
    else { remember('user', m.message); respond(m.id, 'steer', { disposition: 'queued' }); }
    steered?.();
  } else if (m.type === 'abort') {
    if (scenario === 'hang') return;
    aborting?.(); respond(m.id, 'abort');
  }
}).on('close', () => process.exit(0));
