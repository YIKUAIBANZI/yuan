// 扩展页只能经系统的打开事件送过去：写在 Chrome 命令行上的 chrome:// 地址它不认，开出来是新标签页。
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { browser } from '../browsers.ts';
import type { ChromePort } from '../types.ts';
import { open } from './open.ts';

/** app 是应用名，data 是「应用支持」下的数据目录。 */
const APPS = [
  { id: 'chrome', app: 'Google Chrome', data: 'Google/Chrome' },
  { id: 'chrome-beta', app: 'Google Chrome Beta', data: 'Google/Chrome Beta' },
  { id: 'chrome-canary', app: 'Google Chrome Canary', data: 'Google/Chrome Canary' },
  { id: 'edge', app: 'Microsoft Edge', data: 'Microsoft Edge' },
  { id: 'brave', app: 'Brave Browser', data: 'BraveSoftware/Brave-Browser' },
  { id: 'arc', app: 'Arc', data: 'Arc/User Data' },
  { id: 'vivaldi', app: 'Vivaldi', data: 'Vivaldi' },
  { id: 'chromium', app: 'Chromium', data: 'Chromium' },
];
export const RELOAD_HINT = '在扩展页「元」的卡片上点击重新加载';
export const INSTALL_HINT = '在扩展页右上角打开「开发者模式」，再把访达中选中的 chrome 文件夹拖进去';

export const macChrome: ChromePort = {
  installHint: INSTALL_HINT, reloadHint: RELOAD_HINT,
  installed(home) {
    const dirs = home ? [join(home, 'Applications')] : ['/Applications', join(homedir(), 'Applications')];
    return APPS.filter(({ app }) => dirs.some((dir) => existsSync(join(dir, `${app}.app`))))
      .map(({ id, app, data }) => ({ id, app, ...browser(id), data: join(home ?? homedir(), 'Library/Application Support', data) }));
  },
  channel: () => 'chrome',
  async install(dir, at) {
    if (at) {
      await macChrome.open(at, at.url);
      // 扩展页开在最近用的那个 Profile 里：等上面那扇窗真的到了最前。
      await sleep(1500);
    }
    await open('-a', at?.app ?? 'Google Chrome', 'chrome://extensions/');
    await open('-R', dir);
  },
  // 已经开着的也要 -n：不然系统只把它切到最前，后面的参数丢掉；浏览器自己会把第二份并回开着的那份。
  async open({ app, dir }, url) { await open(...(url ? [] : ['-g']), '-na', app, '--args', `--profile-directory=${dir}`, ...(url ? [url] : [])); },
};
