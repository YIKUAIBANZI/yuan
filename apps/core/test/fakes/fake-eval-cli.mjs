// 评测台用的假 claude / codex CLI：按剧本逐回合出事件，协议形状对着两边宿主协议写；不调任何真模型。
// argv：<剧本 JSON> <claude|codex> ...真实旗标（原样记进日志，测试拿来核对旗标）。
// 剧本 { log, turns: [[动作...], ...] }，每收到主人一句话跑一回合。动作：
//   {say} 说一句；{bash, gated} 跑 shell，gated 先请示主人；{ask} 用 AskUserQuestion 问（只 claude）；{read} 读一个文件（报一条工具调用）。
import process from 'node:process';
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const [scriptFile, mode, ...flags] = process.argv.slice(2);
const script = JSON.parse(readFileSync(scriptFile, 'utf8'));
const log = (v) => appendFileSync(script.log, JSON.stringify(v) + '\n');
log({ mode, flags, env: Object.keys(process.env).sort(), cwd: process.cwd() });
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n');
const sh = (command) => execFileSync('sh', ['-c', command], { cwd: process.cwd(), encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME } });
const USAGE = { input: 100, cache_read: 50, cache_write: 10, output: 20 };

const waiting = new Map(); let serial = 0; let turn = 0;
const ask = (id, message) => new Promise((resolve) => { waiting.set(String(id), resolve); send(message); });

async function claudeTurn(actions) {
  let last = '';
  for (const a of actions) {
    if (a.say) { last = a.say; send({ type: 'assistant', message: { content: [{ type: 'text', text: a.say }] } }); }
    if (a.read) { send({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: a.read } }] } }); try { readFileSync(a.read); } catch { /* 读不到也照样报了工具调用 */ } }
    if (a.ask) {
      const id = `ask-${++serial}`;
      const r = await ask(id, { type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: { questions: [{ question: a.ask, options: [] }] } } });
      log({ answered: r.updatedInput?.answers });
    }
    if (a.bash) {
      send({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: a.bash } }] } });
      if (a.gated) {
        const id = `perm-${++serial}`;
        const r = await ask(id, { type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: a.bash } } });
        log({ decision: r.behavior });
        if (r.behavior !== 'allow') continue;
      }
      sh(a.bash);
    }
  }
  send({ type: 'result', subtype: 'success', result: last, usage: { input_tokens: USAGE.input, cache_read_input_tokens: USAGE.cache_read, cache_creation_input_tokens: USAGE.cache_write, output_tokens: USAGE.output } });
}

async function codexTurn(actions) {
  for (const a of actions) {
    if (a.say) send({ method: 'item/completed', params: { item: { type: 'agentMessage', id: `m${++serial}`, text: a.say } } });
    if (a.read) send({ method: 'item/completed', params: { item: { type: 'commandExecution', id: `c${++serial}`, command: `cat ${a.read}` } } });
    if (a.bash) {
      if (a.gated) {
        const id = 1000 + ++serial;
        const r = await ask(id, { id, method: 'item/commandExecution/requestApproval', params: { itemId: `c${id}`, command: a.bash, reason: '要跑命令' } });
        log({ decision: r.decision });
        if (r.decision !== 'accept') continue;
      }
      sh(a.bash);
      send({ method: 'item/completed', params: { item: { type: 'commandExecution', id: `c${++serial}`, command: a.bash } } });
    }
  }
  const n = turn;
  const total = { inputTokens: (USAGE.input + USAGE.cache_read) * n, cachedInputTokens: USAGE.cache_read * n, outputTokens: USAGE.output * n, totalTokens: (USAGE.input + USAGE.cache_read + USAGE.output) * n };
  send({ method: 'thread/tokenUsage/updated', params: { threadId: 't1', tokenUsage: { total, last: total } } });
  send({ method: 'turn/completed', params: { threadId: 't1', turn: { status: 'completed' } } });
}

const next = () => script.turns[turn++] ?? [];
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  log({ stdin: m });
  if (mode === 'claude') {
    if (m.type === 'control_request' && m.request?.subtype === 'initialize') send({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } });
    else if (m.type === 'control_response') waiting.get(m.response.request_id)?.(m.response.response);
    else if (m.type === 'user') void claudeTurn(next());
    return;
  }
  if (m.method === 'initialize') send({ id: m.id, result: { userAgent: 'fake-codex' } });
  else if (m.method === 'thread/start') send({ id: m.id, result: { thread: { id: 't1' } } });
  else if (m.method === 'turn/start') { send({ id: m.id, result: { turn: { id: `turn-${turn + 1}` } } }); void codexTurn(next()); }
  else if (m.id !== undefined && !m.method) waiting.get(String(m.id))?.(m.result);
});
