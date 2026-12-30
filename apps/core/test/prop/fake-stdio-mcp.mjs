// 手写的最小 stdio MCP 服务：不载 SDK，起得快；能按参数在调用当中或之后退出、改自己的工具表。
/* global process, setImmediate */
import { appendFileSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const dir = process.argv[2];
const log = dir && `${dir}/delivered.jsonl`;
if (dir) writeFileSync(`${dir}/pid`, String(process.pid));
const listFile = dir && `${dir}/tools.json`;
const tools = () => (listFile && existsSync(listFile) ? JSON.parse(readFileSync(listFile, 'utf8')) : []);
const send = (m) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
const seen = (id) => existsSync(log) && readFileSync(log, 'utf8').includes(`"id":"${id}"`);

createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === 'initialize') return send({ id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: { listChanged: true } }, serverInfo: { name: 'fake', version: '1' } } });
  if (method === 'tools/list') return send({ id, result: { tools: tools().map((t) => ({ name: t.name, inputSchema: { type: 'object' }, annotations: { readOnlyHint: t.readOnly === true } })) } });
  const args = params?.arguments ?? {};
  if (params?.name === 'change') {
    writeFileSync(listFile, JSON.stringify(args.tools));
    for (let i = 0; i < args.notices; i++) send({ method: 'notifications/tools/list_changed' });
    return send({ id, result: { content: [{ type: 'text', text: 'ok' }] } });
  }
  // 只在头一次投递时退出，重发的那次照常答。
  const first = !seen(args.id);
  appendFileSync(log, `${JSON.stringify({ tool: params.name, id: args.id })}\n`);
  if (first && args.die === 'during') process.exit(1);
  send({ id, result: { content: [{ type: 'text', text: 'ok' }] } });
  if (first && args.die === 'after') setImmediate(() => process.exit(0));
});
