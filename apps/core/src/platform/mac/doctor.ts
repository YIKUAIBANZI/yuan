import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { DoctorPort } from '../types.ts';
import { plistFile } from './launchd.ts';

const runnable = (file: unknown): boolean => {
  if (typeof file !== 'string' || !file.startsWith('/')) return false;
  try { accessSync(file, constants.X_OK); return statSync(file).isFile(); } catch { return false; }
};
const AUTOSTART_REDO = '在看板 设置 › 通用 里把「开机时自动启动」关掉再打开';

export const doctor: DoctorPort = {
  installHint(tool, bundled) {
    if (tool === 'git') return '在终端里运行 xcode-select --install，装上系统的命令行工具；没有 git 元记不住东西，也派不了活';
    if (tool === 'git-filter-repo') return bundled ? '在终端里运行 xcode-select --install：它要用命令行工具里的 python3' : 'brew install git-filter-repo';
    return tool === 'rg' ? '请安装 ripgrep（brew install ripgrep）' : '请安装 gitleaks（brew install gitleaks）';
  },
  // SPEC §5.8：装了开机自启时，核对 plist 里的 node、入口、PATH 里的 rg 和 git 还在；没装只告警。
  autostart({ dataDir, home, run, env }) {
    const file = plistFile(home);
    const name = '开机自启';
    if (!existsSync(file)) return { name, level: 'warn', detail: `没有安装（${file}）`, hint: '在看板 设置 › 通用 里打开「开机时自动启动」' };
    const parsed = run('plutil', ['-convert', 'json', '-o', '-', file], env);
    let plist: { ProgramArguments?: unknown; EnvironmentVariables?: { PATH?: unknown } };
    try {
      if (parsed.timedOut || parsed.status !== 0) throw new Error('unreadable');
      plist = JSON.parse(parsed.stdout) as typeof plist;
    } catch { return { name, level: 'fail', detail: `${file} 无法解析`, hint: AUTOSTART_REDO }; }
    const args = Array.isArray(plist.ProgramArguments) ? plist.ProgramArguments as unknown[] : [];
    const problems: string[] = [];
    if (!runnable(args[0])) problems.push(`node 不存在或不可执行：${String(args[0] ?? '未写')}`);
    if (typeof args[1] !== 'string' || !existsSync(args[1])) problems.push(`入口文件不存在：${String(args[1] ?? '未写')}`);
    const path = typeof plist.EnvironmentVariables?.PATH === 'string' ? plist.EnvironmentVariables.PATH.split(':') : [];
    const missing = ['git', 'rg'].filter(tool => !path.some(dir => runnable(join(dir, tool))));
    if (missing.includes('git')) problems.push('plist 的 PATH 里找不到 git');
    if (problems.length) return { name, level: 'fail', detail: problems.join('；'), hint: AUTOSTART_REDO };
    if (missing.length) return { name, level: 'warn', detail: 'plist 的 PATH 里找不到 rg，自启的元用不了「忘掉」', hint: AUTOSTART_REDO };
    const dirAt = args.indexOf('--data-dir');
    const plistData = dirAt >= 0 && typeof args[dirAt + 1] === 'string' ? resolve(args[dirAt + 1] as string) : undefined;
    if (plistData !== resolve(dataDir)) return { name, level: 'warn', detail: `已安装，但它用的数据目录是 ${plistData ?? '默认目录'}，和这次检查的 ${dataDir} 不同` };
    return { name, level: 'ok', detail: `已安装，node、入口、rg、git 都在（${file}）` };
  },
  hasKey(service, account, { run, env }) {
    const result = run('security', ['find-generic-password', '-s', service, '-a', account, '-w'], env);
    if (result.timedOut) return 'unknown';
    return result.status === 0 && result.stdout.trim() ? 'yes' : 'no';
  },
  portHint: (port) => `在终端里跑 lsof -nP -iTCP:${port} -sTCP:LISTEN 看一眼`,
  extra: () => [],
};
