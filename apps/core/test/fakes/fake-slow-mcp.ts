// 起得慢的假 MCP 服务：等 argv 里那个文件出现了才应答，其余同 fake-mcp-server。文件内容是 die 就当场退出（起不来）。
import { existsSync, readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

const gate = process.argv[2] as string;
while (!existsSync(gate)) await sleep(20);
if (readFileSync(gate, 'utf8') === 'die') process.exit(1);
await import('./fake-mcp-server.ts');
