// 直连对话用各家自己的原生配置；后台工人那套（工具组、隔离目录）由别的测试管。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import type { PermissionReply } from '@yuan/shared';
import { insertConv } from '../src/conversations/store.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import { AcpAdapter, validDirectInit } from '../src/workers/acp-adapter.ts';
import { CODEX_HOME_DIR } from '../src/workers/codex.ts';
import { openPermissionPolicy } from '../src/workers/permission-policy.ts';
import { forgetFixture } from './forget-fixture.ts';

const dirs: string[] = [];
const tmp = () => { const d = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-direct-'))); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

type Line = { kind?: string; method?: string; env?: Record<string, string>; params?: { _meta?: { claudeCode?: { options?: Record<string, unknown> } } } };
/** 起一轮直连，返回替身收到的东西和问过的权限。 */
async function turn(agent: 'claude' | 'codex', scene: string, home = tmp()) {
  const cwd = tmp(); const log = join(home, 'rpc.jsonl');
  // 主人自己的文件夹里本来就有这些，不能因此不开工。
  mkdirSync(join(cwd, '.claude')); writeFileSync(join(cwd, '.claude/settings.local.json'), '{}'); mkdirSync(join(cwd, '.codex'));
  const fake = fileURLToPath(new URL(agent === 'claude' ? './fake-acp-agent.ts' : './fake-codex-agent.ts', import.meta.url));
  const adapter = new AcpAdapter({ env: { PATH: process.env.PATH, HOME: home, OPENAI_API_KEY: 'bait', ANTHROPIC_API_KEY: 'bait' }, dataDir: home, ownFolder: true, command: { command: process.execPath, args: [fake, scene, log] } });
  const asked: { name?: string; rawInput?: unknown; reply: PermissionReply & { effect?: string } }[] = [];
  const said: string[] = [];
  const handle = await adapter.start({ adapter: agent === 'claude' ? 'claude-agent-acp' : 'codex-acp', cwd, env: { HOME: home }, executable: process.execPath, prompt: '你好',
    onSpawn: () => {}, onSession: () => {}, onEvent: (kind, p) => { if (kind === 'message_chunk') said.push((p as { content: { text: string } }).content.text); },
    onPermission: (request) => { const reply = openPermissionPolicy(request, null, { cwd, home }); asked.push({ ...(request as { toolCall: { name: string; rawInput: unknown } }).toolCall, reply }); return reply; } });
  await handle.result;
  const lines = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Line);
  return { home, asked, said: said.join(''), env: lines.find((l) => l.kind === 'env')?.env ?? {}, options: lines.find((l) => l.method === 'session/new')?.params?._meta?.claudeCode?.options };
}

it('Claude 直连：设置、工具、MCP 都不指定，跟主人自己的走；自动记忆开着；模型 key 不带进去', async () => {
  const { env, options } = await turn('claude', 'normal');
  expect(options).toEqual({ allowDangerouslySkipPermissions: false, persistSession: true });
  expect(env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBeUndefined();
  expect(env.CLAUDE_CODE_ENABLE_TASKS).toBeUndefined();
  expect(env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS).toBe('1');
  expect(env.ANTHROPIC_API_KEY).toBeUndefined();
});

it('Claude 直连的核验：主人自己的工具和 MCP 都认；跳过权限确认的模式、对不上的模型不认', () => {
  const init = { permissionMode: 'default', model: 'claude-sonnet-5-6', tools: ['Bash', 'CronCreate', 'mcp__notes__x'], mcp_servers: [{ name: 'notes' }] };
  expect(validDirectInit(init)).toBe(true);
  expect(validDirectInit(init, 'sonnet')).toBe(true);
  expect(validDirectInit(init, 'opus')).toBe(false);
  expect(validDirectInit({ ...init, permissionMode: 'bypassPermissions' })).toBe(false);
});

it('Codex 直连：用主人的 ~/.codex，配置文件原样；只盖命令垫片要的两项；不建工人那个目录', async () => {
  const home = tmp(); const own = join(home, '.codex'); mkdirSync(own);
  const toml = 'model = "gpt-6.3-astra"\n[mcp_servers.notes]\ncommand = "x"\n'; writeFileSync(join(own, 'config.toml'), toml);
  const { env } = await turn('codex', 'normal', home);
  expect(env.CODEX_HOME).toBe(own);
  expect(JSON.parse(env.CODEX_CONFIG ?? '')).toEqual({ allow_login_shell: false, features: { shell_snapshot: false } });
  expect(env.INITIAL_AGENT_MODE).toBe('read-only');
  expect(env.OPENAI_API_KEY).toBeUndefined();
  expect(readFileSync(join(own, 'config.toml'), 'utf8')).toBe(toml);
  expect(existsSync(join(home, CODEX_HOME_DIR))).toBe(false);
});

it('Codex 直连调主人的外部工具：不当成元自己的工具放行，要批，卡上写得出是哪个工具、什么参数', async () => {
  const { asked } = await turn('codex', 'mcp');
  expect(asked).toMatchObject([{ name: 'mcp__notes__send_note', rawInput: { to: '小王' }, reply: { allow: false, effect: 'ask' } }]);
});

it('Codex 直连：主人配置里的警告不混进回答', async () => {
  const { said } = await turn('codex', 'warning');
  expect(said).toBe('fake codex 完成，没有运行真实模型');
});

it('忘掉：直连的 Codex 会话在主人的 ~/.codex 里，只删这条，别的会话不动', async () => {
  const home = tmp(); const f = forgetFixture(); const calls: string[][] = [];
  const writer = new MemoryWriter({ dataDir: f.dataDir, deviceId: f.config.agent.device_id, timezone: f.config.timezone, home,
    deleteCodexThread: (...args) => { calls.push(args); } });
  const sessions = join(home, '.codex/sessions/2026/12/01'); mkdirSync(sessions, { recursive: true });
  writeFileSync(join(sessions, 'rollout-2026-12-01T10-00-00-cx-direct.jsonl'), '聊过外贸');
  writeFileSync(join(sessions, 'rollout-2026-12-01T10-00-00-cx-terminal.jsonl'), '终端里也聊过外贸');
  const conv = insertConv(f.ledger.db, { kind: 'agent', parent: null, agent: 'codex', cwd: tmp(), at: new Date().toISOString() });
  f.ledger.db.prepare('UPDATE conversations SET session_id=? WHERE id=?').run('cx-direct', conv.id);
  const { proposal } = await f.propose();
  await writer.forget(f.confirmation(proposal.id, proposal.digest), proposal);
  expect(calls).toEqual([[home, 'cx-direct', join(home, '.codex')]]);
  expect(f.ledger.db.prepare('SELECT session_id FROM conversations WHERE id=?').get(conv.id)).toEqual({ session_id: null });
});
