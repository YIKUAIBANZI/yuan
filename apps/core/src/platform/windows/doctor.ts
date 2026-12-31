import { existsSync, readFileSync } from 'node:fs';
import type { DoctorPort } from '../types.ts';
import { runName, runValue, scriptFile } from './autostart.ts';
import { powershellSync } from './host.ts';
import { autostartOn } from './service.ts';
import { shell } from './shell.ts';
import { vault } from './vault.ts';

const WINGET = { git: 'Git.Git', rg: 'BurntSushi.ripgrep.MSVC', gitleaks: 'Gitleaks.Gitleaks' };
const AUTOSTART_REDO = '在看板 设置 › 通用 里把「开机时自动启动」关掉再打开';

export const doctor: DoctorPort = {
  installHint(tool, bundled) {
    // 包里自带的缺了，就是包坏了。
    if (bundled && (tool === 'rg' || tool === 'git-filter-repo')) return '重新下载一份元，这份包不全';
    if (tool === 'git-filter-repo') return '装好 Python 后在终端里运行 pip install git-filter-repo';
    return `在终端里运行 winget install -e --id ${WINGET[tool]}，装完重启元${tool === 'git' ? '；没有它元记不住东西，也派不了活' : ''}`;
  },
  autostart({ dataDir }) {
    const name = '开机自启';
    if (!autostartOn(dataDir)) return { name, level: 'warn', detail: '没有安装', hint: '在看板 设置 › 通用 里打开「开机时自动启动」' };
    const file = scriptFile(dataDir);
    const redo = (detail: string) => ({ name, level: 'fail' as const, detail, hint: AUTOSTART_REDO });
    // reg.exe 按本地代码页印，中文路径会读坏，所以经 PowerShell 读。
    const saved = powershellSync(`(Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run').'${runName(dataDir)}'`);
    if (saved.status !== 0) return { name, level: 'warn', detail: `启动项读不了：${saved.stderr.trim()}` };
    if (saved.stdout.trim().toLowerCase() !== runValue(dataDir).toLowerCase()) return redo('启动项指的不是这份数据目录里的启动脚本');
    if (!existsSync(file)) return redo(`启动脚本不见了：${file}`);
    // 源码跑的那种写的是 node 和入口，安装包的只有一个 yuan.cmd。
    const run = /^(?:call )?((?:"[^"]+" )+)--data-dir /m.exec(readFileSync(file, 'utf8'))?.[1] ?? '';
    const files = [...run.matchAll(/"([^"]+)"/g)].map(([, path = '']) => path.replace(/%+/g, '%'));
    if (!files.length) return redo(`启动脚本认不出来：${file}`);
    const gone = files.filter((path) => !existsSync(path));
    if (gone.length) return redo(`启动脚本里的文件不见了：${gone.join('、')}`);
    return { name, level: 'ok', detail: `已安装，启动脚本和它要的文件都在（${file}）` };
  },
  hasKey: (service, account) => (vault.has(service, account) ? 'yes' : 'no'),
  portHint: (port) => `在终端里跑 Get-NetTCPConnection -State Listen -LocalPort ${port} 看一眼`,
  extra() {
    try { return [{ name: 'Git Bash', level: 'ok', detail: shell.bash() }]; }
    catch (error) { return [{ name: 'Git Bash', level: 'fail', detail: (error as Error).message, hint: doctor.installHint('git', false) }]; }
  },
};
