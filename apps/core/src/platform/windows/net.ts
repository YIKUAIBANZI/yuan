import type { NetPort } from '../types.ts';
import { powershell, systemExe } from './host.ts';

export const net: NetPort = {
  ssh: systemExe('OpenSSH\\ssh.exe'),
  async systemProxy() {
    const server = (await powershell("$p=Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'; if ($p.ProxyEnable) { [string]$p.ProxyServer }")).trim();
    // 一种写法是一个地址管全部，另一种是 http=…;https=…;socks=…。
    const at = server.includes('=') ? /(?:^|;)https=([^;]+)/i.exec(server)?.[1] : server;
    return at ? `http://${at.replace(/^https?:\/\//i, '')}` : null;
  },
};
