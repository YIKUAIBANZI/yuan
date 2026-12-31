import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { shellQuote } from '../quote.ts';
import type { ServicePort } from '../types.ts';
import { plistFile } from './launchd.ts';

// 这些字符在 shell 里不用引号；~ 只在不加引号时展开，所以有别的字符就整条加引号、不写 ~。
const PLAIN = /^[A-Za-z0-9_@%+=:,./-]+$/;
function shellPath(path: string, home: string): string {
  if (!PLAIN.test(path)) return shellQuote(path);
  if (PLAIN.test(home) && path.startsWith(`${home}/`)) return `~${path.slice(home.length)}`;
  return path;
}

export const service: ServicePort = {
  onStopRequest: () => () => {},
  async requestStop(_dataDir, pid) { process.kill(pid, 'SIGTERM'); },
  relaunch({ dataDir, home, label, env, run }) {
    const file = plistFile(home, label);
    if (!existsSync(file)) return { kind: 'foreground', text: '没开开机自启，在这个终端里前台启动' };
    const parsed = run('plutil', ['-convert', 'json', '-o', '-', file], env);
    if (parsed.status !== 0) return { kind: 'foreground', text: `开机自启配置读不了（${file}），在这个终端里前台启动` };
    const args = (JSON.parse(parsed.stdout) as { ProgramArguments?: string[] }).ProgramArguments ?? [];
    const at = args.indexOf('--data-dir');
    const plistData = at >= 0 && args[at + 1] !== undefined ? resolve(args[at + 1] as string) : undefined;
    // 别的数据目录的 job 是另一个 core 的，绝不碰。
    if (plistData !== resolve(dataDir)) return { kind: 'foreground', text: `开机自启管的是另一份数据目录（${plistData ?? '默认目录'}），不动它，在这个终端里前台启动` };

    const domain = `gui/${String(process.getuid?.())}`;
    const loaded = run('launchctl', ['print', `${domain}/${label}`], env).status === 0;
    const launched = loaded ? run('launchctl', ['kickstart', `${domain}/${label}`], env) : run('launchctl', ['bootstrap', domain, file], env);
    if (launched.status !== 0) {
      const output = launched.stdout.trim();
      return { kind: 'failed', text: `launchctl ${loaded ? 'kickstart' : 'bootstrap'} 失败（退出码 ${String(launched.status)}）${output ? `：${output}` : ''}` };
    }
    return { kind: 'started', text: '由 launchd 管着', waiting: 'launchd 在拉元', log: join(dataDir, 'logs/launchd.err.log') };
  },
  typed: (words, home) => words.map((word) => shellPath(word, home)).join(' '),
};
