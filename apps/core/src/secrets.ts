import type { Config } from './config.ts';
import { buildProbeEnv } from './doctor.ts';
import { platform, type VaultPort } from './platform/index.ts';
import { macVault, type RunSecurity, type SpawnInherit } from './platform/mac/vault.ts';

export type { RunSecurity, SpawnInherit };
/** runSecurity 只有测试给：按 security 命令的形状应答的内存钥匙串。 */
const vaultOf = (runSecurity?: RunSecurity): VaultPort => (runSecurity ? macVault(runSecurity) : platform.vault);

// 每轮要给配置里和主人加的每个模型各读一次钥匙串（一次 20–50ms，串行）：读到的记一分钟。
// 没读到不记，主人刚存上要立刻认；测试注入的 runSecurity 不记，行为不变。
const KEY_FRESH_MS = 60_000;
const readKeys = new Map<string, { at: number; value: string }>();
// 发起后被忘过的读不记：它可能在写之前就读到了旧值，晚回来会把旧值塞回去。忘得极少，全局一个代次够用。
let forgets = 0;
const forgetKey = (service: string, account: string) => { forgets++; readKeys.delete(`${service}\0${account}`); };

async function readKey(service: string, account: string, env: NodeJS.ProcessEnv, runSecurity?: RunSecurity): Promise<string | undefined> {
  if (runSecurity) return vaultOf(runSecurity).read(service, account, buildProbeEnv(env));
  const id = `${service}\0${account}`;
  const hit = readKeys.get(id);
  if (hit && Date.now() - hit.at < KEY_FRESH_MS) return hit.value;
  const gen = forgets;
  const value = await platform.vault.read(service, account, buildProbeEnv(env));
  if (value && gen === forgets) readKeys.set(id, { at: Date.now(), value });
  return value;
}
async function writeKey(service: string, account: string, value: string, env: NodeJS.ProcessEnv, runSecurity?: RunSecurity): Promise<void> {
  forgetKey(service, account);
  const gen = forgets;
  // 写的同时可能有一轮读到旧的记下了：写完再忘，没存上也一样。
  await vaultOf(runSecurity).write(service, account, value, buildProbeEnv(env)).catch((error: unknown) => { forgetKey(service, account); throw error; });
  const quiet = gen === forgets;
  forgetKey(service, account);
  // 期间没有别的写和删，刚读回来比过的就是现值。
  if (quiet && !runSecurity) readKeys.set(`${service}\0${account}`, { at: Date.now(), value });
}
async function removeKey(service: string, account: string, env: NodeJS.ProcessEnv, runSecurity?: RunSecurity): Promise<void> {
  await vaultOf(runSecurity).remove(service, account, buildProbeEnv(env));
  forgetKey(service, account);
}

export async function resolveKey(provider: { key: Config['providers'][string]['key'] }, {
  env, runSecurity,
}: { env: NodeJS.ProcessEnv; runSecurity?: RunSecurity }): Promise<string | undefined> {
  const key = provider.key;
  if (key.source === 'env') return env[key.name]?.trim() || undefined;
  try {
    return await readKey(key.service, key.account, env, runSecurity);
  } catch {
    return undefined;
  }
}

export const SECRET_NAMES = ['telegram-bot-token', 'feishu-app-id', 'feishu-app-secret', 'brave-key', 'tavily-key', 'jev-key', 'relay-key'] as const;
export type SecretName = (typeof SECRET_NAMES)[number];
export const isSecretName = (s: string): s is SecretName => (SECRET_NAMES as readonly string[]).includes(s);

export const secretEnvName = (name: SecretName) => `YUAN_SECRET_${name.toUpperCase().replace(/-/g, '_')}`;

/** 渠道凭据：先看环境变量 YUAN_SECRET_<NAME>，再看钥匙串（service yuan，account 就是名字）。 */
export async function channelSecret(name: SecretName, { env, runSecurity }: { env: NodeJS.ProcessEnv; runSecurity?: RunSecurity }): Promise<string | undefined> {
  const fromEnv = env[secretEnvName(name)]?.trim();
  if (fromEnv) return fromEnv;
  return vaultOf(runSecurity).read('yuan', name, buildProbeEnv(env));
}

/** 在终端里问主人要，不回显，直接进钥匙串。返回退出码。spawn 只有测试给。 */
export const setSecret = (name: SecretName, { spawn }: { spawn?: SpawnInherit } = {}): Promise<number> =>
  (spawn ? macVault(undefined, spawn) : platform.vault).ask('yuan', name);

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

export function keychainModelKeys({ env, runSecurity }: { env: NodeJS.ProcessEnv; runSecurity?: RunSecurity }): ModelKeys {
  const account = (id: string) => `model-${id}`;
  return {
    get: (id) => readKey('yuan', account(id), env, runSecurity),
    set: (id, key) => writeKey('yuan', account(id), key, env, runSecurity),
    delete: (id) => removeKey('yuan', account(id), env, runSecurity),
  };
}

/** 钥匙串里存一段任意长的文本（service yuan）：连接器的令牌和注册信息。 */
export type BlobStore = { get(account: string): Promise<string | undefined>; set(account: string, text: string): Promise<void>; delete(account: string): Promise<void> };
export function keychainBlob({ env, runSecurity }: { env: NodeJS.ProcessEnv; runSecurity?: RunSecurity }): BlobStore {
  const { long } = vaultOf(runSecurity);
  return {
    get: (account) => long.read('yuan', account, buildProbeEnv(env)),
    set: (account, text) => long.write('yuan', account, text, buildProbeEnv(env)),
    delete: (account) => long.remove('yuan', account, buildProbeEnv(env)),
  };
}

/** 钥匙串里任意一条（service + account）的写和删。 */
export function keychainEntry({ env, runSecurity }: { env: NodeJS.ProcessEnv; runSecurity?: RunSecurity }) {
  return {
    set: (service: string, account: string, key: string) => writeKey(service, account, key, env, runSecurity),
    delete: (service: string, account: string) => removeKey(service, account, env, runSecurity),
  };
}
