import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { browser } from '../browsers.ts';
import type { ChromePort, InstalledBrowser } from '../types.ts';
import { explorer, launchGui } from './gui.ts';

/** dir 在 Program Files 和用户的 AppData\Local 下都是同一个写法：Application 里是程序，User Data 里是数据。 */
const APPS = [
  { id: 'chrome', dir: 'Google\\Chrome', exe: 'chrome.exe' },
  { id: 'chrome-beta', dir: 'Google\\Chrome Beta', exe: 'chrome.exe' },
  { id: 'chrome-canary', dir: 'Google\\Chrome SxS', exe: 'chrome.exe' },
  { id: 'edge', dir: 'Microsoft\\Edge', exe: 'msedge.exe' },
  { id: 'brave', dir: 'BraveSoftware\\Brave-Browser', exe: 'brave.exe' },
  { id: 'vivaldi', dir: 'Vivaldi', exe: 'vivaldi.exe' },
  { id: 'chromium', dir: 'Chromium', exe: 'chrome.exe' },
];

export function browsers(home?: string): InstalledBrowser[] {
  const local = home ? join(home, 'AppData', 'Local') : process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local');
  const roots = home ? [local] : [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], local].filter((dir): dir is string => !!dir);
  return APPS.flatMap(({ id, dir, exe }) => {
    const app = roots.map((root) => join(root, dir, 'Application', exe)).find((file) => existsSync(file));
    return app ? [{ id, label: browser(id).label, app, data: join(local, dir, 'User Data') }] : [];
  });
}

export const windowsChrome: ChromePort = {
  // 命令行上的 chrome:// 地址 Chrome 和 Edge 都不认，开出来是新标签页，只能请主人自己输。
  installHint: '在浏览器地址栏输入 chrome://extensions 打开扩展页，打开「开发者模式」，再把文件资源管理器中选中的 chrome 文件夹拖进去',
  reloadHint: '在浏览器地址栏输入 chrome://extensions 打开扩展页，在「元」的卡片上点击重新加载',
  installed: browsers,
  channel: () => (browsers().some((b) => b.id === 'chrome') ? 'chrome' : 'msedge'),
  async install(dir, at) {
    const app = at?.app ?? (browsers().find((b) => b.id === 'chrome') ?? browsers()[0])?.app;
    if (!app) throw new Error('这台电脑上没找到 Chrome 或 Edge');
    if (at) await windowsChrome.open(at, at.url); else await launchGui(app, []);
    await explorer(`/select,"${dir}"`);
  },
  open: ({ app, dir }, url) => launchGui(app, [`--profile-directory=${dir}`, ...(url ? [url] : [])]),
};
