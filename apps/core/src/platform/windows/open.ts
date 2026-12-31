import type { OpenPort } from '../types.ts';
import { browsers } from './chrome.ts';
import { explorer, launchGui } from './gui.ts';
import { powershell, systemExe } from './host.ts';

export const windowsOpen: OpenPort = {
  // 不经 cmd 的 start：它会把地址里的 & 当成下一条命令。
  async url(url) {
    const { protocol, href } = new URL(url);
    if (!['http:', 'https:'].includes(protocol)) throw new Error(`只打开网页地址：${protocol}`);
    await launchGui(systemExe('rundll32.exe'), ['url.dll,FileProtocolHandler', href]);
  },
  folder: (path) => explorer(`"${path}"`),
  reveal: (path) => explorer(`/select,"${path}"`),
  async window(url) {
    const found = browsers();
    const exe = (found.find((b) => b.id === 'edge') ?? found.find((b) => b.id === 'chrome') ?? found[0])?.app;
    if (!exe) throw new Error('没找到 Edge 或 Chrome，装一个再打开元。');
    await launchGui(exe, [`--app=${url}`]);
  },
  async alert(text) {
    // 0x50000 是弹到最前、盖在别的窗口上面。
    await powershell(`$w=New-Object -ComObject WScript.Shell; [void]$w.Popup($stdin, 0, '元', 0x50010)`, { input: text });
  },
};
