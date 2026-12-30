import { execFile, spawn as nodeSpawn } from 'node:child_process';
import { promisify } from 'node:util';
import type { Config } from './config.ts';
import { buildProbeEnv } from './doctor.ts';
import type { CommandResult } from './doctor.ts';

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

// 每轮要给配置里和主人加的每个模型各读一次钥匙串（一次 20–50ms，串行）：读到的记一分钟。
// 没读到不记，主人刚存上要立刻认；测试注入的 runSecurity 不记，行为不变。
const KEY_FRESH_MS = 60_000;
const readKeys = new Map<string, { at: number; value: string }>();
// 发起后被忘过的读不记：它可能在写之前就读到了旧值，晚回来会把旧值塞回去。忘得极少，全局一个代次够用。
let forgets = 0;
const forgetKey = (service: string, account: string) => { forgets++; readKeys.delete(`${service}\0${account}`); };

async function readKeychain(service: string, account: string, env: NodeJS.ProcessEnv, runSecurity: RunSecurity): Promise<string | undefined> {
  const memo = runSecurity === runSecurityDefault;
  const id = `${service}\0${account}`;
  const hit = memo ? readKeys.get(id) : undefined;
  if (hit && Date.now() - hit.at < KEY_FRESH_MS) return hit.value;
  const gen = forgets;
  const result = await runSecurity('security', ['find-generic-password', '-s', service, '-a', account, '-w'], buildProbeEnv(env));
  const value = result.status === 0 && !result.timedOut ? result.stdout.trim() || undefined : undefined;
  if (memo && value && gen === forgets) readKeys.set(id, { at: Date.now(), value });
  return value;
}

export async function resolveKey(provider: { key: Config['providers'][string]['key'] }, {
  env, runSecurity = runSecurityDefault,
}: { env: NodeJS.ProcessEnv; runSecurity?: RunSecurity }): Promise<string | undefined> {
  const key = provider.key;
  if (key.source === 'env') return env[key.name]?.trim() || undefined;
  try {
    return await readKeychain(key.service, key.account, env, runSecurity);
  } catch {
    return undefined;
  }
}

export const SECRET_NAMES = ['telegram-bot-token', 'feishu-app-id', 'feishu-app-secret', 'brave-key', 'tavily-key', 'jev-key', 'relay-key'] as const;
export type SecretName = (typeof SECRET_NAMES)[number];
export const isSecretName = (s: string): s is SecretName => (SECRET_NAMES as readonly string[]).includes(s);

export const secretEnvName = (name: SecretName) => `YUAN_SECRET_${name.toUpperCase().replace(/-/g, '_')}`;

/** 渠道凭据：先看环境变量 YUAN_SECRET_<NAME>，再看钥匙串（service yuan，account 就是名字）。 */
export async function channelSecret(name: SecretName, { env, runSecurity = runSecurityDefault }: { env: NodeJS.ProcessEnv; runSecurity?: RunSecurity }): Promise<string | undefined> {
  const fromEnv = env[secretEnvName(name)]?.trim();
  if (fromEnv) return fromEnv;
  const result = await runSecurity('security', ['find-generic-password', '-s', 'yuan', '-a', name, '-w'], buildProbeEnv(env));
  return result.status === 0 && !result.timedOut ? result.stdout.trim() || undefined : undefined;
}

export type SpawnInherit = (command: string, args: string[], opts: { stdio: 'inherit' }) => Promise<number>;
export const spawnDefault: SpawnInherit = (command, args, opts) =>
  new Promise((resolve, reject) => {
    const child = nodeSpawn(command, args, opts);
    child.once('error', reject);
    child.once('close', (code) => resolve(code ?? 1));
  });

/** 密钥由 security 自己在终端里提示输入、不回显；我们的进程不经手。返回 security 的退出码。 */
export function setSecret(name: SecretName, { spawn = spawnDefault }: { spawn?: SpawnInherit } = {}): Promise<number> {
  return spawn('security', ['add-generic-password', '-U', '-s', 'yuan', '-a', name, '-w'], { stdio: 'inherit' });
}

/** 主人在模型页加的 API 模型的密钥：钥匙串 service yuan、account model-<id>。只进不出：接口从不把它读回去。 */
export type ModelKeys = { get(id: string): Promise<string | undefined>; set(id: string, key: string): Promise<void>; delete(id: string): Promise<void> };
/** 进钥匙串前在边界验一次：可见 ASCII，不含空白、引号、反斜杠，才能原样放进 security -i 那一行。 */
export const MODEL_KEY_PATTERN = /^[\x21\x23-\x26\x28-\x5B\x5D-\x7E]+$/;
export const KEY_ERROR = '密钥只能是可见的英文字符，不含空格、引号和反斜杠';

/** 存之前拿去问平台，平台答了但不认；别的错都算没连上。 */
export class SecretRefused extends Error {}
/** 问平台时的原始报错，给日志用。有的平台把密钥放在地址里，报错会带出来，先抹掉。 */
export function askError(error: unknown, keys: string[]): string {
  const { message, cause } = error as Error;
  const said: unknown[] = [message];
  // 代理回 502 时真原因在第二层 cause 里，外面那层只说「Request was cancelled.」。
  for (let c = cause as { code?: string; message?: string; cause?: unknown } | undefined; c; c = c.cause as typeof c) said.push(c.code, c.message);
  return keys.reduce((text, key) => text.replaceAll(key, '***'), said.filter(Boolean).join(' '));
}

export function keychainModelKeys({ env, runSecurity = runSecurityDefault }: { env: NodeJS.ProcessEnv; runSecurity?: RunSecurity }): ModelKeys {
  const account = (id: string) => `model-${id}`;
  const get = (id: string) => readKeychain('yuan', account(id), env, runSecurity);
  return {
    get,
    async set(id, key) {
      // 密钥走标准输入，不进命令行参数（ps 看得见）。
      const child = nodeSpawn('security', ['-i'], { env: buildProbeEnv(env), stdio: ['pipe', 'ignore', 'ignore'] });
      const closed = new Promise<number>((resolve, reject) => { child.once('error', reject); child.once('close', (code) => resolve(code ?? 1)); });
      child.stdin.end(`add-generic-password -U -s yuan -a ${account(id)} -w "${key}"\n`);
      const code = await closed;
      // 写的同时有一轮读到旧的记下了：写完再忘，读回来才是新的。
      forgetKey('yuan', account(id));
      // 交互模式里单条命令失败不一定反映在退出码上，读回来比一下才算存上。
      if (code !== 0 || (await get(id)) !== key) throw new Error('钥匙串没存上');
    },
    async delete(id) {
      await runSecurity('security', ['delete-generic-password', '-s', 'yuan', '-a', account(id)], buildProbeEnv(env));
      forgetKey('yuan', account(id));
    },
  };
}

/** 钥匙串里存一段任意长的文本（service yuan）：连接器的令牌和注册信息。 */
export type BlobStore = { get(account: string): Promise<string | undefined>; set(account: string, text: string): Promise<void>; delete(account: string): Promise<void> };
// security -i 一行超过约 4000 字符会被悄悄截断：先 base64url（字符集放得进 -w "…"），再切段。
// 第 0 段存在 account 下，内容是「段数.第 0 段」；其余存在 account.i 下。
const BLOB_PART = 3000;

export function keychainBlob({ env, runSecurity = runSecurityDefault }: { env: NodeJS.ProcessEnv; runSecurity?: RunSecurity }): BlobStore {
  const part = (account: string, i: number) => (i ? `${account}.${i}` : account);
  const read = async (account: string) => {
    const result = await runSecurity('security', ['find-generic-password', '-s', 'yuan', '-a', account, '-w'], buildProbeEnv(env));
    return result.status === 0 && !result.timedOut ? result.stdout.trim() || undefined : undefined;
  };
  const remove = (account: string) => runSecurity('security', ['delete-generic-password', '-s', 'yuan', '-a', account], buildProbeEnv(env));
  const count = async (account: string) => { const head = await read(account); return head ? Number(head.slice(0, head.indexOf('.'))) : 0; };
  return {
    async get(account) {
      const head = await read(account);
      if (!head) return undefined;
      const dot = head.indexOf('.');
      const parts = [head.slice(dot + 1)];
      for (let i = 1; i < Number(head.slice(0, dot)); i++) {
        const rest = await read(part(account, i));
        if (rest === undefined) throw new Error('钥匙串里这一条不全');
        parts.push(rest);
      }
      return Buffer.from(parts.join(''), 'base64url').toString('utf8');
    },
    async set(account, text) {
      const encoded = Buffer.from(text, 'utf8').toString('base64url');
      const parts: string[] = [];
      for (let i = 0; i === 0 || i < encoded.length; i += BLOB_PART) parts.push(encoded.slice(i, i + BLOB_PART));
      const before = await count(account);
      for (const [i, chunk] of parts.entries()) {
        const value = i ? chunk : `${parts.length}.${chunk}`;
        await runSecurity('security', ['-i'], buildProbeEnv(env), `add-generic-password -U -s yuan -a ${part(account, i)} -w "${value}"\n`);
        // 交互模式里单条命令失败不反映在退出码上，读回来比一下才算存上。
        if ((await read(part(account, i))) !== value) throw new Error('钥匙串没存上');
      }
      for (let i = parts.length; i < before; i++) await remove(part(account, i));
    },
    async delete(account) {
      for (let i = (await count(account)) - 1; i >= 0; i--) await remove(part(account, i));
    },
  };
}

/** 钥匙串里任意一条（service + account）的写和删；key 走标准输入，不进命令行参数。 */
export function keychainEntry({ env, runSecurity = runSecurityDefault }: { env: NodeJS.ProcessEnv; runSecurity?: RunSecurity }) {
  return {
    async set(service: string, account: string, key: string): Promise<void> {
      await runSecurity('security', ['-i'], buildProbeEnv(env), `add-generic-password -U -s ${service} -a ${account} -w "${key}"\n`);
      forgetKey(service, account);
      // 交互模式里单条命令失败不反映在退出码上，读回来比一下才算存上。
      const back = await runSecurity('security', ['find-generic-password', '-s', service, '-a', account, '-w'], buildProbeEnv(env));
      if (back.status !== 0 || back.stdout.trim() !== key) throw new Error('钥匙串没存上');
    },
    async delete(service: string, account: string): Promise<void> {
      await runSecurity('security', ['delete-generic-password', '-s', service, '-a', account], buildProbeEnv(env));
      forgetKey(service, account);
    },
  };
}
