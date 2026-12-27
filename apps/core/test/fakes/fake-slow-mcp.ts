// 起得慢的假 MCP 服务：等 argv 里那个文件出现了才应答，其余同 fake-mcp-server。
import { existsSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

while (!existsSync(process.argv[2] as string)) await sleep(20);
await import('./fake-mcp-server.ts');
