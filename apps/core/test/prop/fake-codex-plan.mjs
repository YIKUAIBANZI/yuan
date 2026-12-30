// 照 app-server 回话的假 codex：收到哪些动态工具名就记下，剧本（用户消息里的 ⟦{json}⟧）让它按发来的名字逐个调，或发一条批命令的请求。
import process from 'node:process';
import { appendFileSync } from 'node:fs';

const logFile = process.argv.find((a) => a.startsWith('--log='))?.slice(6);
const log = (entry) => { if (logFile) appendFileSync(logFile, JSON.stringify(entry) + '\n'); };
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n');
// 只按 \n 切行：readline 把正文里的 U+2028 也当换行。
const onLines = (take) => { let rest = ''; process.stdin.setEncoding('utf8').on('data', (c) => { const lines = (rest + c).split('\n'); rest = lines.pop(); lines.forEach(take); }).on('end', () => process.exit(0)); };
if (process.argv.includes('login')) process.exit(0);
const full = (t) => t.namespace ? `${t.namespace}__${t.tool}` : t.tool;
let tools = [], threads = 0, turns = 0, ids = {}, queue = [];
const notify = (method, params) => send({ method, params: { threadId: ids.thread, turnId: ids.turn, ...params } });
const next = () => {
  const step = queue.shift();
  if (step) send({ ...step, id: 'req', params: { threadId: ids.thread, turnId: ids.turn, ...step.params } });
  else notify('turn/completed', { turn: { id: ids.turn, status: 'completed' } });
};
onLines((line) => {
  const m = JSON.parse(line), p = m.params;
  if (!m.method) { if (m.id === 'req') next(); return; }
  if (m.method === 'initialize') send({ id: m.id, result: {} });
  else if (m.method === 'thread/start' || m.method === 'thread/resume') {
    if (m.method === 'thread/start') tools = p.dynamicTools.flatMap((t) => t.type === 'namespace' ? t.tools.map((x) => ({ namespace: t.name, tool: x.name })) : [{ namespace: null, tool: t.name }]);
    ids = { thread: m.method === 'thread/resume' ? p.threadId : `thread-${process.pid}-${++threads}` };
    log({ method: m.method, names: m.method === 'thread/start' ? tools.map(full) : null });
    send({ id: m.id, result: { thread: { id: ids.thread } } });
  } else if (m.method === 'turn/start') {
    ids.turn = `turn-${++turns}`;
    log({ method: 'turn', names: tools.map(full) });
    send({ id: m.id, result: { turn: { id: ids.turn } } });
    const plan = JSON.parse([...p.input[0].text.matchAll(/⟦(.*?)⟧/gs)].at(-1)?.[1] ?? '{}');
    queue = plan.command !== undefined ? [{ method: 'item/commandExecution/requestApproval', params: { itemId: 'cmd', command: plan.command } }]
      : (plan.call ? tools : []).map((t, i) => ({ method: 'item/tool/call', params: { ...t, arguments: {}, callId: `call-${i}` } }));
    next();
  } else send({ id: m.id, result: {} });
});
