// 把这份代码跑成一个真的元，拿来试用：临时数据目录、随机端口、真的本机大脑和工人；不起渠道、不碰真钥匙串、不连 7788。
// pnpm try "第一句" "第二句"   一句一轮，印出元用了什么工具、回了什么，然后退出
// pnpm try                    起着不退，印出看板地址（带配对码），用浏览器点
// --wait                      派出去的活等它做完再往下，元后来主动说的话也印出来
// --brain codex               换一家大脑，默认用本机装了的第一家（claude 在前）
// --data <目录>               接着用上一次的数据目录（试重启、试存下来的东西）
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import Database from 'better-sqlite3';
import type { AgentStatus, MessagesResponse } from '@yuan/shared';
import { call, get, pair } from '../src/chat/client.ts';
import { browserBuiltin, browserWindow, profileOf } from '../src/agent/mcp-browser.ts';
import { agentDirs, scanAgents } from '../src/agent/brain/catalog.ts';
import { initDataDir } from '../src/init.ts';
import { Ledger } from '../src/ledger/db.ts';
import { createPairCode } from '../src/pairing.ts';
import { refreshWeb } from '../src/restart.ts';
import type { BlobStore, ModelKeys, RunSecurity } from '../src/secrets.ts';
import { sitesOf } from '../src/settings/browser.ts';
import { fakeDesktop } from '../src/platform/fake.ts';
import { getSetting, setSetting } from '../src/settings/store.ts';
import { createCore } from '../src/start.ts';

const TURN_MS = 10 * 60_000;
const WORK_MS = 90 * 60_000;
const { values, positionals } = parseArgs({ allowPositionals: true, options: { brain: { type: 'string' }, data: { type: 'string' }, wait: { type: 'boolean' } } });

// 真钥匙串里有主人的渠道密钥和连接器令牌，这里全换成内存里的空仓库。
const memory = (): BlobStore & ModelKeys => {
  const kept = new Map<string, string>();
  return { get: async (k) => kept.get(k), set: async (k, v) => { kept.set(k, v); }, delete: async (k) => { kept.delete(k); } };
};
const noKeychain: RunSecurity = () => ({ status: 44, stdout: '' });

const dataDir = values.data ? resolve(values.data) : mkdtempSync(join(tmpdir(), 'yuan-try-'));
initDataDir(dataDir);
const installed = [...scanAgents(agentDirs(process.env)).keys()];
const brain = values.brain ?? ['claude', 'codex'].find((id) => installed.includes(id)) ?? installed[0];
if (!brain) throw new Error('本机没有装能当大脑的命令行（claude、codex）');
const seed = new Ledger(dataDir);
seed.db.prepare('INSERT OR REPLACE INTO brain_order(brain, position) VALUES (?, 0)').run(brain);
setSetting(seed, 'pulse', false);
// 新装的默认进沙盒，Banz 那台不进：照他的用法试。在看板里改过就以改的为准。
if (getSetting(seed, 'workers.sandbox') === undefined) setSetting(seed, 'workers.sandbox', false);
seed.close();

if (!positionals.length) console.log(refreshWeb(fileURLToPath(new URL('../../../', import.meta.url))) ?? '看板是新的');
// 自带浏览器的登录资料在临时数据目录里，不是主人那份；电脑操控和主人自己的 Chrome 不带。
const login = browserWindow(profileOf(dataDir));
const core = await createCore({ dataDir, browserWindow: login, mcpBuiltins: (ledger) => [browserBuiltin(dataDir, () => sitesOf(ledger), login)], env: process.env, port: 0, output: () => {}, orphanTmpRoot: join(dataDir, 'run/orphan-tmp'),
  channels: [], runSecurity: noKeychain, modelKeys: memory(), mcpSecrets: memory(), desktop: fakeDesktop() });
const link = await pair(dataDir, core.port);
console.log(`大脑 ${brain} · 数据 ${dataDir}`);

if (positionals.length) {
  const db = new Database(join(dataDir, 'ledger.db'), { readonly: true });
  let failed = false;
  const said = async () => (await get<MessagesResponse>(link, '/api/messages?limit=50')).messages.filter((m) => m.type === 'assistant_message');
  // 派出去的活在跑时状态是「在干活」，看有没有在答的那一轮才知道它说没说完。
  const idle = async () => (await get<AgentStatus>(link, '/api/agent/status')).turn_id === null;
  const working = () => db.prepare("SELECT title, status FROM tickets WHERE status IN ('open','running')").all() as { title: string; status: string }[];
  for (const text of positionals) {
    console.log(`\n你：${text}`);
    const since = (db.prepare('SELECT COALESCE(MAX(rowid),0) n FROM agent_steps').get() as { n: number }).n;
    const start = Date.now();
    const sent = await call(link, 'POST', '/api/messages', { text, client_id: `try-${randomUUID()}` });
    if (!sent.ok) throw new Error(`发不出去：${sent.status} ${JSON.stringify(sent.body)}`);
    const { event_id: id } = sent.body as { event_id: string };
    let reply: Awaited<ReturnType<typeof said>> = [];
    while (!reply.length && Date.now() - start < TURN_MS) {
      await sleep(300);
      if (await idle()) reply = (await said()).filter((m) => m.inbound_ids.includes(id));
    }
    for (const s of db.prepare('SELECT tool, status FROM agent_steps WHERE rowid > ? ORDER BY rowid').all(since) as { tool: string; status: string }[]) console.log(`  · ${s.tool}（${s.status}）`);
    for (const m of reply) console.log(`元：${m.text}`);
    if (!reply.length) { failed = true; console.log(`元：（${Math.round(TURN_MS / 60_000)} 分钟没回，看 ${join(dataDir, 'logs')}）`); }
    console.log(`  ${((Date.now() - start) / 1000).toFixed(1)} 秒`);
    if (!values.wait || !working().length) continue;
    console.log(`  等活做完：${working().map((t) => t.title).join('、')}`);
    const seen = new Set((await said()).map((m) => m.event_id));
    // 连着几拍都没活、没在说话才算完：活刚收工、元还没开口时有个空当。
    for (let quiet = 0; quiet < 10 && Date.now() - start < WORK_MS; quiet = working().length || !await idle() ? 0 : quiet + 1) {
      await sleep(1000);
      for (const m of await said()) if (!seen.has(m.event_id)) { seen.add(m.event_id); console.log(`元：${m.text}`); }
    }
    console.log(`  ${Math.round((Date.now() - start) / 60_000)} 分钟`);
  }
  db.close(); await core.close();
  process.exit(failed ? 1 : 0);
}
// 同一台机器上可能有好几个工人各起各的，按名字杀会关掉别人的。
console.log(`看板 ${link.base}/#pair=${createPairCode(dataDir).code}\n关掉：kill ${process.pid}`);
const stop = () => { void core.close().then(() => process.exit(0)); };
process.on('SIGINT', stop); process.on('SIGTERM', stop);
