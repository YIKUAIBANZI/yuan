// 真机的「去安装」。扩展页只能经系统的打开事件送过去：写在 Chrome 命令行上的 chrome:// 地址它不认，开出来是新标签页。
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { BrowserPort, ChromePort } from './mac-port.ts';

const open = (...args: string[]) => promisify(execFile)('/usr/bin/open', args);

export const realBrowser: BrowserPort = { open: async (url) => { await open(url); } };

export const realChrome: ChromePort = {
  install: async (dir) => {
    await open('-a', 'Google Chrome', 'chrome://extensions/');
    await open('-R', dir);
  },
};
