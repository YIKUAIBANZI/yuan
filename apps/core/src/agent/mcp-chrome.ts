// core 自带的第三台：主人自己的 Chrome。页面操作用 Playwright 的 MCP，经扩展接到他开着的标签页上；认页、开页、建组在 chrome/。
// 主人给「元的浏览器」选了 Profile 时，那个 Profile 也是这么接的，另起一台叫 profile。
// 要主人装扩展，默认关；用的是他的登录，只给元自己用，派出去的工人拿不到。网站档位和「发送、付款」那套闸门跟元自己的浏览器同一套。
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { BrowserSites } from '@yuan/shared';
import type { ChromeDesk } from '../chrome/desk.ts';
import type { Profiles } from '../chrome/profiles.ts';
import { stillTools, withTabs } from '../chrome/tools.ts';
import { profileFirst } from './device-notes.ts';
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

export function chromeBuiltin(dataDir: string, sites: () => BrowserSites, desk: ChromeDesk, as: Pick<Builtin, 'name' | 'label' | 'about'> = { name: 'chrome', label: '你的 Chrome' }): Builtin {
  const cli = join(dirname(createRequire(import.meta.url).resolve('playwright/package.json')), 'cli.js');
  const outputDir = join(dataDir, 'run', as.name);
  const config = join(outputDir, 'mcp-config.json');
  const uploads = join(outputDir, 'uploads');
  rmSync(join(uploads, FRONT_UPLOADS), { recursive: true, force: true });
  return {
    ...as, command: process.execPath, args: [cli, 'mcp', '--config', config, '--output-dir', outputDir],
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

/** 主人给「元的浏览器」选的那个 Profile。选了才由设置页连上。 */
export const profileBuiltin = (dataDir: string, sites: () => BrowserSites, profiles: Profiles): Builtin =>
  chromeBuiltin(dataDir, sites, profiles.desk, { name: 'profile', label: '元的浏览器', about: () => ({ ...(profiles.name !== null && { open_tab: profileFirst(profiles.name) }) }) });
