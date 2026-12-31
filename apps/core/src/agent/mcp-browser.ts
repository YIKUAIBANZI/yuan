// core 自带的浏览器：Playwright 自己的 MCP 服务，用本机装的 Chrome，显示窗口，资料夹固定在数据目录里，登录态留着。
// 主人按网站定档：这次调用动的网站 = 要去的地址（navigate），或当前页。
// 主人要登录时开一扇有窗口的 Chrome，用同一个资料夹；它开着时元用不了浏览器（同一个资料夹两边不能同时开）。
import { randomUUID } from 'node:crypto';
import { constants, copyFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Page } from 'playwright';
import type { BrowserSites, SiteMode } from '@yuan/shared';
import { platform } from '../platform/index.ts';
import { uploadsDir } from '../workers/sandbox.ts';
import { helperOf } from '../computer/helper.ts';
import { browserOrder } from './device-notes.ts';
import type { Builtin, Guard } from './mcp.ts';

// 版本升级时逐个审查新工具。页面代码、网络明细和存储导出不进入模型或执行器。
export const browserTools = new Set([
  'browser_navigate', 'browser_navigate_back', 'browser_close', 'browser_tabs', 'browser_snapshot', 'browser_find',
  'browser_take_screenshot', 'browser_click', 'browser_type', 'browser_press_key', 'browser_hover',
  'browser_select_option', 'browser_wait_for', 'browser_file_upload', 'browser_handle_dialog',
]);

// 只解析 Playwright tabs list 的 Result，不从网页正文或模型参数猜下标。
export function tabUrls(result: string): Map<number, string> {
  const tabs = new Map<number, string>();
  for (const line of result.split('\n').slice(1)) {
    if (!line.trim()) break;
    const m = /^- (\d+):(?: \(current\))? \[.*?\]\(([^\s]+)\)$/.exec(line);
    if (!m || Number(m[1]) !== tabs.size || line.split('](').length !== 2) break;
    tabs.set(tabs.size, m[2] as string);
  }
  return tabs;
}
const SIGNING_IN = '主人正在元的浏览器里登录，关了窗口再用';

export const profileOf = (dataDir: string) => join(dataDir, 'browser', 'banzmolt');

// 主人没装 Chrome 时，Windows 上用 Edge。
const channel = () => platform.desktop({ dataDir: '', env: process.env }).chrome.channel();

// 两边都读系统钥匙串，才能解开主人在 Chrome 里已有的 cookies；不能用 Playwright 默认的假钥匙串。
const launchOptions = { headless: false, ignoreDefaultArgs: ['--use-mock-keychain', '--password-store=basic'] };

/** 主人去登录的那扇窗：有窗口的 Chrome，和元的浏览器同一个资料夹、同样的系统钥匙串设置。 */
export type BrowserWindow = {
  /** 开着或正在开：元这时用不了浏览器。 */
  isOpen(): boolean;
  /** release：开之前放出资料夹（叫 MCP 关掉它的浏览器）。closed：窗口没了，不管是主人关的、设置里关的还是 core 退出。 */
  open(release: () => Promise<unknown>, closed: () => void, moved?: () => void): Promise<void>;
  /** 窗口里有一页停在 Google 的「不让登录」上；变了叫 moved。 */
  refused(): boolean;
  close(): Promise<void>;
};
/** 起一扇窗，页面翻了就报一次各页的网址；关掉时要发 close 事件（Playwright 的 BrowserContext 就是这样）。测试传假的，不真开 Chrome。 */
export type Launch = (profileDir: string, urls: (now: string[]) => void) => Promise<{ close(): Promise<void>; on(event: 'close', fn: () => void): unknown }>;

// 用 Playwright 管窗口的关闭和资料夹释放，启动参数与 MCP 共用系统钥匙串设置。
const chrome: Launch = async (dir, urls) => {
  const { chromium } = await import('playwright');
  const ctx = await chromium.launchPersistentContext(dir, { ...launchOptions, channel: channel(), viewport: null, ignoreDefaultArgs: ['--enable-automation', ...launchOptions.ignoreDefaultArgs] });
  // mac 上关掉最后一个窗口 Chrome 不退，资料夹一直占着：最后一页关了就当主人关了窗口。
  const tell = () => urls(ctx.pages().map((p) => p.url()));
  const watch = (p: Page) => {
    p.on('framenavigated', tell);
    p.on('close', () => { if (ctx.pages().length) tell(); else void ctx.close(); });
  };
  ctx.pages().forEach(watch);
  ctx.on('page', watch);
  return ctx;
};

export function browserWindow(profileDir: string, launch: Launch = chrome): BrowserWindow {
  // 放资料夹、起 Chrome 这段也算开着：不然元趁这空当把 MCP 的浏览器拉起来，又占住资料夹。
  let opening = false;
  let win: Awaited<ReturnType<Launch>> | undefined;
  let refused = false;
  return {
    isOpen: () => opening || win !== undefined,
    refused: () => refused,
    open: async (release, closed, moved) => {
      if (opening || win) return;
      opening = true;
      try {
        const result = await release() as { isError?: boolean; text?: string } | undefined;
        if (result?.isError && result.text !== '没有这个外部工具') throw new Error(result.text || '没有释放浏览器资料夹');
        const w = await launch(profileDir, (urls) => {
          const now = urls.some(googleRefused);
          if (now !== refused) { refused = now; moved?.(); }
        });
        win = w;
        w.on('close', () => { if (win === w) { win = undefined; refused = false; closed(); } });
      } finally { opening = false; }
    },
    close: async () => { await win?.close(); },
  };
}

/** Google 认出是自动化的浏览器、不让登录时停的那一页。只认出来告诉主人，不去绕。 */
export function googleRefused(url: string): boolean {
  const u = URL.parse(url);
  return u?.hostname === 'accounts.google.com' && u.pathname.includes('/signin/rejected');
}

/** 主人写的网站或整个网址 → 主机名；about:blank、file: 这类没有主机的回 undefined。 */
export function hostOf(text: string): string | undefined {
  const t = text.trim().toLowerCase();
  return URL.parse(/^[a-z][a-z0-9+.-]*:\/\//.test(t) ? t : `http://${t}`)?.hostname.replace(/\.$/, '') || undefined;
}

/** 这个主机按哪条算：写 example.com 连它的子域也算，多条都中取最长的；都不中按默认档，各主机各算一处。 */
export function siteOf(host: string, sites: BrowserSites): { key: string; mode: SiteMode } {
  const hit = sites.rules.filter((r) => host === r.site || host.endsWith(`.${r.site}`)).sort((a, b) => b.site.length - a.site.length)[0];
  return hit ? { key: hit.site, mode: hit.mode } : { key: host, mode: sites.default };
}

/** 按主人定的档判一个网址；不是网页的一律不碰。 */
export function gateSite(url: unknown, sites: BrowserSites): NonNullable<ReturnType<Guard>> {
  const parsed = typeof url === 'string' && URL.parse(url);
  if (!parsed || !['https:', 'http:'].includes(parsed.protocol)) return { key: '', block: '无法确认目标网址或协议，停止操作' };
  const host = parsed.hostname.replace(/\.$/, '');
  const { key, mode } = siteOf(host, sites);
  return mode === 'block' ? { key, host, block: `主人不许去 ${host}` } : mode === 'ask' ? { key, host, ask: `要打开 ${host}，你设了先问` } : { key, host };
}

/** window：登录窗口；测试的搭法没有它。 */
export function browserGuard(sites: () => BrowserSites, window?: Pick<BrowserWindow, 'isOpen'>): Guard {
  return (tool, args, page, _snapshot, tabs) => {
    // 登录窗口占着资料夹，哪个工具都起不来浏览器，离开当前页的也一样拦。
    if (window?.isOpen()) return { key: '', block: SIGNING_IN };
    const deny = { key: '', block: '无法确认目标网址或协议，停止操作' };
    if (!browserTools.has(tool)) return deny;
    if (tool === 'browser_navigate_back' || tool === 'browser_close') return null;
    const a = (args ?? {}) as { action?: string; index?: number; url?: string; paths?: string[] };
    // 关掉文件选择框，什么都不发出去。上一步失败、不知道在哪页时也得关得掉，不然它一直挡着。
    if (tool === 'browser_file_upload' && !a.paths?.length) return null;
    let url = tool === 'browser_navigate' ? a.url : page;
    if (tool === 'browser_tabs') {
      if (a.action === 'new') url = a.url ?? 'about:blank';
      else if (a.action === 'select') {
        if (a.url !== undefined || a.index === undefined) return deny;
        url = tabs?.get(a.index);
      } else if ((a.action === 'list' || a.action === 'close') && a.url === undefined) return null;
      else return deny;
    }
    if (url === 'about:blank') return tool === 'browser_navigate' || tool === 'browser_tabs' ? null : deny;
    return gateSite(url, sites());
  };
}

// Playwright 只读得到 core 的工作目录和 output-dir，工人目录里的文件会报 outside allowed roots。网页可能到提交那一刻才读文件，所以留到票结束。
export const stageUploads = (dataDir: string, paths: string[], ticketId: string): string[] => copyUploads(uploadsDir(dataDir, ticketId), paths);
export function copyUploads(root: string, paths: string[]): string[] {
  return paths.map((path) => {
    const dir = join(root, randomUUID());
    mkdirSync(dir, { recursive: true });
    copyFileSync(path, join(dir, basename(path)), constants.COPYFILE_FICLONE);
    return join(dir, basename(path));
  });
}
/** 元自己传的没有票，用这个当票号；没有票结束那次清理，下次启动时清。 */
export const FRONT_UPLOADS = 'front';
/** profile：主人选的 Profile 叫什么，说明里写先后用。 */
export function browserBuiltin(dataDir: string, sites: () => BrowserSites, window: BrowserWindow, profile: () => string | null = () => null): Builtin {
  // cli.js 不在 playwright 的 exports 里，只能从包目录拼。
  const cli = join(dirname(createRequire(import.meta.url).resolve('playwright/package.json')), 'cli.js');
  const outputDir = join(dataDir, 'run', 'browser');
  const config = join(outputDir, 'mcp-config.json');
  rmSync(uploadsDir(dataDir, FRONT_UPLOADS), { recursive: true, force: true });
  // Playwright MCP 的 CLI 没有 ignoreDefaultArgs 开关，要通过配置文件传给 launchPersistentContext。
  mkdirSync(outputDir, { recursive: true });
  // 由助手代起 Chrome，它自己蹦到最前时切回主人原来那个应用。真要起浏览器才编助手，不拖慢 core 启动；编不了就直接起，只是会蹦一下。
  const starter = join(outputDir, 'chrome');
  const quoted = (path: string) => `'${path.replaceAll("'", "'\\''")}'`;
  writeFileSync(starter, `#!/bin/sh
${quoted(process.execPath)} ${quoted(fileURLToPath(new URL('../computer/build.ts', import.meta.url)))} ${quoted(dataDir)} >/dev/null 2>&1 && exec ${quoted(helperOf(dataDir)[0] as string)} "$@"
exec '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' "$@"
`, { mode: 0o755 });
  writeFileSync(config, JSON.stringify({ browser: { launchOptions: { ...launchOptions, channel: channel(), ...(platform.info.os === 'mac' && { executablePath: starter }) } } }));
  return {
    name: 'browser', label: '浏览器', page: true, solo: true, command: process.execPath,
    args: [cli, 'mcp', '--browser', channel(), '--config', config, '--user-data-dir', profileOf(dataDir), '--output-dir', outputDir,
      '--init-script', fileURLToPath(new URL('../computer/page-cursor.js', import.meta.url))],
    guard: browserGuard(sites, window),
    about: () => ({ browser_navigate: browserOrder(profile()) }),
    stage: (paths, ticketId) => stageUploads(dataDir, paths, ticketId),
  };
}
