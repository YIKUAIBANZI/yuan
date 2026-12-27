// 只会 stdio MCP 的 agent 用这个桥接到元的本机 HTTP MCP 端点：逐行收 JSON-RPC，原样 POST 过去，有回包就写回。
// 地址和令牌走环境变量，不进命令行参数（ps 看得见参数）。有 YUAN_MCP_SOCKET 时走 unix socket（工人在沙盒里连不了 TCP）。
// 工人 CLI 在沙盒里直接用 node 跑这个文件，只能用 node 内置模块。
import { Buffer } from 'node:buffer';
import { request } from 'node:http';
import process from 'node:process';
import { createInterface } from 'node:readline';

const url = process.env.YUAN_MCP_URL; const token = process.env.YUAN_MCP_TOKEN; const socketPath = process.env.YUAN_MCP_SOCKET;
const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}` };
const post = (body) => (socketPath
  ? new Promise((resolve, reject) => {
    const req = request({ socketPath, path: '/worker', method: 'POST', headers: { ...headers, 'content-length': Buffer.byteLength(body) } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(body);
  })
  : globalThis.fetch(url, { method: 'POST', headers, body }).then(async (res) => ({ status: res.status, text: await res.text() })));

createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  void post(line).then(({ status, text }) => { if (status === 200) process.stdout.write(`${text.trim()}\n`); });
});
