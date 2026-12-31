// 真机的「去安装」。扩展页只能经系统的打开事件送过去：写在 Chrome 命令行上的 chrome:// 地址它不认，开出来是新标签页。
import { execFile } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { BrowserPort, ChromePort } from './mac-port.ts';

const open = (...args: string[]) => promisify(execFile)('/usr/bin/open', args);

export const realBrowser: BrowserPort = { open: async (url) => { await open(url); } };

export const realChrome: ChromePort = {
  install: async (dir, at) => {
    if (at) {
      await realChrome.open(at, at.url);
      // 扩展页开在最近用的那个 Profile 里：等上面那扇窗真的到了最前。
      await sleep(1500);
    }
    await open('-a', at?.app ?? 'Google Chrome', 'chrome://extensions/');
    await open('-R', dir);
  },
  // 已经开着的也要 -n：不然系统只把它切到最前，后面的参数丢掉；浏览器自己会把第二份并回开着的那份。
  open: async ({ app, dir }, url) => { await open(...(url ? [] : ['-g']), '-na', app, '--args', `--profile-directory=${dir}`, ...(url ? [url] : [])); },
};
