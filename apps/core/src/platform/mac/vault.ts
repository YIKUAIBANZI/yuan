import { execFile, spawn as nodeSpawn } from 'node:child_process';
import { promisify } from 'node:util';
import type { CommandResult, VaultPort } from '../types.ts';

export type RunSecurity = (command: string, args: string[], env: NodeJS.ProcessEnv, input?: string) => CommandResult | Promise<CommandResult>;
const exec = promisify(execFile);
const runSecurityDefault: RunSecurity = async (command, args, env, input) => {
  let timer: NodeJS.Timeout | undefined;
  try {
    const run = exec(command, args, { env, encoding: 'utf8' });
    // 不用 execFile 自带的 timeout：主线程堵过 5 秒后它先到期、关掉 stdout，早已正常退出的结果就成了「退出码 0、内容空」。
    // 到点再宽限一秒，让事件循环先收到已到的结果。
    timer = setTimeout(() => { timer = setTimeout(() => run.child.kill(), 1000); }, 5000);
    if (input !== undefined) run.child.stdin?.end(input);
    const { stdout } = await run;
    return { status: 0, stdout };
  } catch (error) {
    const { code, signal } = error as { code?: number | string | null; signal?: string | null };
    // 44 是钥匙串里没这一条，平常事。不记 message 和输出，免得带出密钥。
    if (code !== 44) console.error('[keychain]', args[0], args.includes('-a') ? args[args.indexOf('-a') + 1] : '', `code=${code} signal=${signal}`);
    return { status: null, stdout: '' };
  } finally {
    clearTimeout(timer);
  }
};

export type SpawnInherit = (command: string, args: string[], opts: { stdio: 'inherit' }) => Promise<number>;
const spawnDefault: SpawnInherit = (command, args, opts) =>
  new Promise((resolve, reject) => {
    const child = nodeSpawn(command, args, opts);
    child.once('error', reject);
    child.once('close', (code) => resolve(code ?? 1));
  });

// security -i 一行超过约 4000 字符会被悄悄截断：先 base64url（字符集放得进 -w "…"），再切段。
// 第 0 段存在 account 下，内容是「段数.第 0 段」；其余存在 account.i 下。
const PART = 3000;

export function macVault(run: RunSecurity = runSecurityDefault, spawn: SpawnInherit = spawnDefault): VaultPort {
  const read: VaultPort['read'] = async (service, account, env) => {
    const result = await run('security', ['find-generic-password', '-s', service, '-a', account, '-w'], env);
    return result.status === 0 && !result.timedOut ? result.stdout.trim() || undefined : undefined;
  };
  const write: VaultPort['write'] = async (service, account, value, env) => {
    // 密钥走标准输入，不进命令行参数（ps 看得见）。
    await run('security', ['-i'], env, `add-generic-password -U -s ${service} -a ${account} -w "${value}"\n`);
    // 交互模式里单条命令失败不反映在退出码上，读回来比一下才算存上。
    if ((await read(service, account, env)) !== value) throw new Error('钥匙串没存上');
  };
  const remove: VaultPort['remove'] = async (service, account, env) => { await run('security', ['delete-generic-password', '-s', service, '-a', account], env); };

  const part = (account: string, i: number) => (i ? `${account}.${i}` : account);
  const count = async (service: string, account: string, env: NodeJS.ProcessEnv) => {
    const head = await read(service, account, env);
    return head ? Number(head.slice(0, head.indexOf('.'))) : 0;
  };
  return {
    read, write, remove,
    long: {
      async read(service, account, env) {
        const head = await read(service, account, env);
        if (!head) return undefined;
        const dot = head.indexOf('.');
        const parts = [head.slice(dot + 1)];
        for (let i = 1; i < Number(head.slice(0, dot)); i++) {
          const rest = await read(service, part(account, i), env);
          if (rest === undefined) throw new Error('钥匙串里这一条不全');
          parts.push(rest);
        }
        return Buffer.from(parts.join(''), 'base64url').toString('utf8');
      },
      async write(service, account, value, env) {
        const encoded = Buffer.from(value, 'utf8').toString('base64url');
        const parts: string[] = [];
        for (let i = 0; i === 0 || i < encoded.length; i += PART) parts.push(encoded.slice(i, i + PART));
        const before = await count(service, account, env);
        for (const [i, chunk] of parts.entries()) await write(service, part(account, i), i ? chunk : `${parts.length}.${chunk}`, env);
        for (let i = parts.length; i < before; i++) await remove(service, part(account, i), env);
      },
      async remove(service, account, env) {
        for (let i = (await count(service, account, env)) - 1; i >= 0; i--) await remove(service, part(account, i), env);
      },
    },
    // 由 security 自己在终端里提示输入、不回显；我们的进程不经手。
    ask: (service, account) => spawn('security', ['add-generic-password', '-U', '-s', service, '-a', account, '-w'], { stdio: 'inherit' }),
  };
}
export const vault: VaultPort = macVault();
