import dns from 'node:dns';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// 测试直接 fetch 看板的地址；*.localhost 在 Windows 上解析不了，Mac 本来就认。
// 这里不引 platform：它先加载了，测试里的 vi.mock 就换不到它用的 node 内置模块。
if (process.platform === 'win32') {
  const real = dns.lookup as (...args: unknown[]) => void;
  dns.lookup = ((host: string, ...rest: unknown[]) => { real(host.endsWith('.localhost') ? '127.0.0.1' : host, ...rest); }) as unknown as typeof dns.lookup;
}

// 元会去 %APPDATA% 里找桌面版 OpenCode；指到临时目录，测试看不见这台机器装了什么。
if (process.platform === 'win32') process.env.APPDATA = mkdtempSync(join(tmpdir(), 'yuan-appdata-'));
