// 钥匙串的内存替身（键是 服务/账号），顶替 core 里调 macOS security 的那一层。
// 看板接 Jev 会存、删 yuan/jev-key：e2e 和设计演示都不能落到真机的钥匙串上。
import type { RunSecurity } from '../../core/src/secrets.ts';

export function fakeKeychain(): { entries: Map<string, string>; runSecurity: RunSecurity } {
  const entries = new Map<string, string>();
  const entry = (a: string[]) => `${a[a.indexOf('-s') + 1]}/${a[a.indexOf('-a') + 1]}`;
  const runSecurity: RunSecurity = (_cmd, args, _env, input) => {
    const added = input?.match(/^add-generic-password -U -s (\S+) -a (\S+) -w "(.*)"\n$/);
    if (args[0] === '-i' && added) { entries.set(`${added[1]}/${added[2]}`, added[3] ?? ''); return { status: 0, stdout: '' }; }
    if (args[0] === 'delete-generic-password') return { status: entries.delete(entry(args)) ? 0 : 44, stdout: '' };
    const found = args[0] === 'find-generic-password' ? entries.get(entry(args)) : undefined;
    return found === undefined ? { status: 44, stdout: '' } : { status: 0, stdout: `${found}\n` };
  };
  return { entries, runSecurity };
}
