// core 自带的第三台：主人自己的 Chrome。页面操作用 Playwright 的 MCP，经扩展接到他开着的标签页上；认页、开页、建组在 chrome/。
// 要主人装扩展，默认关；用的是他的登录，只给元自己用，派出去的工人拿不到。网站档位和「发送、付款」那套闸门跟元自己的浏览器同一套。
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { BrowserSites } from '@yuan/shared';
import type { ChromeDesk } from '../chrome/desk.ts';
import { stillTools, withTabs } from '../chrome/tools.ts';
import { copyUploads, FRONT_UPLOADS, gateSite } from './mcp-browser.ts';
import type { Builtin, Guard } from './mcp.ts';

export function chromeGuard(sites: () => BrowserSites, desk: Pick<ChromeDesk, 'urlOf'>): Guard {
  return (tool, args, page) => {
    if (stillTools.has(tool)) return null;
    const a = (args ?? {}) as { url?: unknown; tab?: unknown };
    if (tool === 'use_tab') {
      const url = desk.urlOf(Number(a.tab));
      return url === undefined ? { key: '', block: '没有这个编号，先用 tabs 列一遍' } : gateSite(url, sites());
    }
    const url = tool === 'open_tab' || tool === 'browser_navigate' ? a.url : page;
    // 自己刚开的空白页、还没接着哪页：没有网站可判，放过去由 desk 说清楚。
    return url === undefined || url === 'about:blank' ? null : gateSite(url, sites());
  };
}

export function chromeBuiltin(dataDir: string, sites: () => BrowserSites, desk: ChromeDesk): Builtin {
  const cli = join(dirname(createRequire(import.meta.url).resolve('playwright/package.json')), 'cli.js');
  const outputDir = join(dataDir, 'run', 'chrome');
  const config = join(outputDir, 'mcp-config.json');
  const uploads = join(outputDir, 'uploads');
  rmSync(join(uploads, FRONT_UPLOADS), { recursive: true, force: true });
  return {
    name: 'chrome', label: '你的 Chrome', command: process.execPath, args: [cli, 'mcp', '--config', config, '--output-dir', outputDir],
    guard: chromeGuard(sites, desk), off: true, page: true, own: true, still: stillTools,
    // 接口地址带口令，写进只有主人能读的文件，不放在命令行上。
    prepare: async () => {
      const cdpEndpoint = await desk.relay.listen();
      mkdirSync(outputDir, { recursive: true });
      writeFileSync(config, JSON.stringify({ browser: { cdpEndpoint } }), { mode: 0o600 });
    },
    wrap: (client) => withTabs(client, desk, sites),
    stage: (paths, ticketId) => copyUploads(join(uploads, ticketId), paths),
  };
}
