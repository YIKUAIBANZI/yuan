import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { dump } from 'js-yaml';
import { createPairCode } from '../src/pairing.ts';
import { initDataDir } from '../src/init.ts';
import { loadConfig, watchdogSchema } from '../src/config.ts';
import type { Config } from '../src/config.ts';
import type { RunSecurity } from '../src/secrets.ts';
import type { Live } from '../src/settings/store.ts';
import { workersSchema, type WorkersRegistry } from '../src/workers/registry.ts';
import type Database from 'better-sqlite3';

/** 要在里面建 unix socket 的目录：和真票目录一样短。macOS 的 socket 路径上限 104 字节，os.tmpdir() 下面放不下。 */
export const shortTmp = (): string => realpathSync(mkdtempSync(join(process.env.YUAN_TEST_TICKET_TMP_ROOT ?? '/tmp', 'yuan-t-')));
export function testConfig(dataDir: string, baseUrl: string) {
  initDataDir(dataDir);
  const file = join(dataDir, 'config/yuan.yaml');
  const config = loadConfig(file);
  // 测试中的日期和流水都按 +08:00 构造，不能继承 CI/宿主机的时区。
  config.timezone = 'Asia/Shanghai';
  config.providers.local = { base_url: baseUrl, api: 'openai-completions', key: { source: 'env', name: 'YUAN_TEST_KEY' } };
  config.models.router = { provider: 'local', model: 'deepseek-flash', thinking: 'off' };
  // 三家搜索都指向关着的端口、key 走没设的环境变量，测试永远碰不到钥匙串和真网络。
  const search = (name: string) => ({ base_url: 'http://127.0.0.1:9', key: { source: 'env' as const, name } });
  config.search = { brave: search('YUAN_BRAVE_KEY'), tavily: search('YUAN_TAVILY_KEY'), deepseek: search('YUAN_DEEPSEEK_SEARCH_KEY') };
  writeFileSync(file, dump(config));
  return config;
}
/** 看板接口要的运行中配置：工人表和看门狗用空的。 */
export function testLive(config: Config): Live {
  return { config, workers: workersSchema.parse({ workers: {}, bash_allow: [], sandbox: false }), watchdog: watchdogSchema.parse({}) };
}
/** 内存里的钥匙串，照 security 命令的形状应答：测试不碰真钥匙串。 */
export function fakeKeychain() {
  const items = new Map<string, string>();
  const runSecurity: RunSecurity = (_command, args, _env, input) => {
    if (args[0] === '-i') {
      const m = /-s (\S+) -a (\S+) -w "(.*)"$/.exec((input ?? '').split('\n')[0] ?? '');
      if (m) items.set(`${m[1]}/${m[2]}`, m[3] as string);
      return { status: 0, stdout: '' };
    }
    const at = `${args[args.indexOf('-s') + 1]}/${args[args.indexOf('-a') + 1]}`;
    if (args[0] === 'delete-generic-password') { items.delete(at); return { status: 0, stdout: '' }; }
    const value = items.get(at);
    return value === undefined ? { status: 44, stdout: '' } : { status: 0, stdout: `${value}\n` };
  };
  return { items, runSecurity };
}
export function saveConfig(dataDir: string, config: ReturnType<typeof loadConfig>) {
  writeFileSync(join(dataDir, 'config/yuan.yaml'), dump(config));
}
// 起真进程的测试在忙机器和 CI 上常过 5 秒；等到就走，放宽只影响真失败时多等。
export async function waitFor(check: () => boolean | Promise<boolean>, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!await check()) {
    if (Date.now() > end) throw new Error('等待测试条件超时');
    await delay(10);
  }
}
export function jsonLines(file: string): Record<string, unknown>[] {
  return readFileSync(file, 'utf8').trim().split('\n').map((s) => JSON.parse(s) as Record<string, unknown>);
}

export function present<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error('测试前提缺失');
  return value;
}

// 可注入 app.request，进程内测试与真实 HTTP 共用配对和请求头规则。
export async function boardClient(dataDir: string, port: number, send: (url: string, init?: RequestInit) => Response | Promise<Response> = fetch) {
  const { code } = createPairCode(dataDir); const base = `http://yuan.localhost:${port}`;
  const response = await send(`${base}/api/pair`, { method: 'POST', headers: { Origin: base, Host: `yuan.localhost:${port}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) });
  if (response.status !== 200) throw new Error(`测试配对失败：${response.status}`);
  const cookie = present(response.headers.get('set-cookie')).split(';')[0] ?? '';
  return (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers); headers.set('Cookie', cookie); headers.set('Host', `yuan.localhost:${port}`);
    if (!['GET', 'HEAD', 'OPTIONS'].includes(init.method?.toUpperCase() ?? 'GET')) headers.set('Origin', base);
    return send(`${base}${path}`, { ...init, headers });
  };
}

/** 工人表平时由模型页连着的提供方现算（start.ts 装的 getter）；直接测 runner、元的单测用这张固定的。 */
export function testWorkers(workers: WorkersRegistry['workers'], rest: Record<string, unknown> = {}): WorkersRegistry {
  const registry = workersSchema.parse({ bash_allow: [], ...rest });
  registry.workers = workers;
  return registry;
}
/** createCore 起的元：模型页次序里有这几家（没停用），工人表就有它们；claude 当工人叫 claude-code。 */
export function connectProviders(db: Database.Database, ids: string[]): void {
  const insert = db.prepare('INSERT OR IGNORE INTO brain_order(brain, position) VALUES (?, (SELECT COALESCE(MAX(position), -1) + 1 FROM brain_order))');
  for (const id of ids) insert.run(id);
}
