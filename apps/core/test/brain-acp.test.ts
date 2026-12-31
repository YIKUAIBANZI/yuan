import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { AcpBrain, type AcpBrainOptions } from '../src/agent/brain/acp.ts';
import { cliEnv } from '../src/agent/brain/proc.ts';
import { baseWorkerEnv } from '../src/workers/env.ts';
import { blindNote, CLAUDE_SYSTEM_PROMPT, CLI_SYSTEM_PROMPT, SessionStore } from '../src/agent/brain/cli.ts';
import { DEFAULT_PERMISSION_POLICY } from '@yuan/shared';
import type { BrainEvent, BrainMessage, BrainTurnInput, PermissionAsk } from '../src/agent/brain/types.ts';
import type { YuanTool } from '../src/agent/types.ts';
import { platform } from '../src/platform/index.ts';

const Type = createRequire(import.meta.resolve('@earendil-works/pi-ai'))('typebox') as {
  Object(properties: Record<string, unknown>): Record<string, unknown>; String(): Record<string, unknown>;
};
const fakeAcp = fileURLToPath(new URL('./fakes/fake-acp-brain.mjs', import.meta.url));
const fakeClaude = fileURLToPath(new URL('./fakes/fake-claude.mjs', import.meta.url));
const echo: YuanTool = { name: 'echo', label: 'echo', description: '回声', parameters: Type.Object({ text: Type.String() }),
  execute: async (_id, args) => ({ content: [{ type: 'text', text: (args as { text: string }).text }], details: {} }) };
type Log = { pid: number; method: string; params?: Record<string, unknown>; text?: string; prompt?: { type: string; text?: string; data?: string; mimeType?: string }[]; env?: string[];
  unauth?: number; init?: { capabilities: unknown }; list?: { tools: { name: string }[] }; call?: { content: { text: string }[]; isError: boolean } };
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0)) await close(); });

function fixture(mode = '', overrides: Partial<AcpBrainOptions> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-acp-')); const db = new Database(':memory:');
  db.exec('CREATE TABLE turns (id TEXT PRIMARY KEY)');
  for (const m of ['0021_brain.sql', '0022_brain_picks.sql', '0030_brain_stable.sql', '0041_brain_session_view.sql', '0071_brain_session_blocks.sql']) db.exec(readFileSync(new URL('../migrations/' + m, import.meta.url), 'utf8'));
  db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)');
  const log = join(dir, 'acp-log.jsonl');
  const options: AcpBrainOptions = { kind: 'claude', dataDir: dir, db, bin: [process.execPath],
    env: { PATH: process.env.PATH, HOME: dir, DEEPSEEK_API_KEY: 'fake', ANTHROPIC_API_KEY: 'fake', TELEGRAM_BOT_TOKEN: 'fake' },
    command: { command: process.execPath, args: [fakeAcp, `--log=${log}`, `--mode=${mode}`] }, ...overrides };
  const brain = new AcpBrain(options); const events: BrainEvent[] = [];
  cleanups.push(async () => { await brain.close(); db.close(); });
  const input = (text: string, extra: Partial<BrainTurnInput> = {}): BrainTurnInput => ({ channel: 'web', turnId: 't1',
    prompt: { stable: '人设', memory: '', summary: '', turn: '当前背景', system: '' }, history: [], pending: [{ id: 'u1', role: 'user', text, at: 1, seq: 1 }],
    tools: [echo], blockTool: () => undefined, model: 'sonnet', effort: 'low', onEvent: (e) => { events.push(e); }, ...extra });
  const logs = (): Log[] => readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Log);
  return { brain, db, dir, events, input, logs, store: new SessionStore(db, 'claude-acp') };
}
const texts = (events: BrainEvent[]) => events.flatMap((e) => e.type === 'text' ? [e.delta] : []).join('');
async function waitFor(predicate: () => boolean) { for (let i = 0; i < 300 && !predicate(); i++) await delay(10); expect(predicate()).toBe(true); }
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

describe('AcpBrain', () => {
  it('连接器接上，工具名变了：换进程重拉清单，接回原会话；只改描述不换', async () => {
    const f = fixture(); const more: YuanTool = { ...echo, name: 'mcp__amap__route' };
    const turn = (n: number, tools: YuanTool[]) => f.brain.startTurn(f.input('tool', { turnId: `t${n}`, tools,
      history: Array.from({ length: n - 1 }, (_, i): BrainMessage => ({ id: `u${i + 1}`, role: 'user', text: `第${i + 1}轮独有`, at: i + 1, seq: i + 1, turnId: `t${i + 1}` })),
      pending: [{ id: `u${n}`, role: 'user', text: 'tool', at: n, seq: n }] })).done;
    const pids = () => new Set(f.logs().map((l) => l.pid)).size;
    await turn(1, [echo]); const session = f.store.get('web')?.session_id;
    await turn(2, [{ ...echo, description: '回声·工人手上 3 件' }]);
    expect(pids()).toBe(1);
    expect((await turn(3, [echo, more])).status).toBe('finished');
    expect(pids()).toBe(2);
    expect(f.logs().filter((l) => l.method === 'session/new')).toHaveLength(1);
    expect(f.logs().find((l) => l.method === 'session/resume')?.params).toMatchObject({ sessionId: session });
    expect(f.logs().filter((l) => l.method === 'mcp').at(-1)?.list?.tools.map((t) => t.name)).toEqual(['echo', 'mcp__amap__route']);
    expect(f.logs().filter((l) => l.method === 'session/prompt').at(-1)?.text).not.toContain('第1轮独有');
  });
  it('后台问答另开进程和会话，传模型档位、不挂 MCP，并把用量还给调用方', async () => {
    const f = fixture('nosys');
    expect((await f.brain.startTurn(f.input('前台聊天')).done).status).toBe('finished');
    const before = f.store.get('web');
    const background = await f.brain.once({ system: '后台规则', prompt: '后台正文', model: 'opus', effort: 'high', timeoutMs: 5000 });
    expect(background).toMatchObject({ text: '你好，Banz。', usage: { input: 4, output: 2, cacheRead: 10, cacheWrite: 1, totalTokens: 17 } });
    expect(f.store.get('web')).toEqual(before);
    const logs = f.logs();
    const foreground = logs.find(l => l.method === 'session/prompt' && l.text?.includes('前台聊天'));
    const reply = logs.find(l => l.method === 'session/prompt' && l.text?.endsWith('后台正文'));
    expect(reply?.pid).not.toBe(foreground?.pid);
    expect(reply?.text).toMatch(/^后台规则[\s\S]+后台正文$/);
    const rpc = logs.filter(l => l.pid === reply?.pid);
    expect(rpc.find(l => l.method === 'session/new')?.params).toMatchObject({ mcpServers: [] });
    expect(rpc.filter(l => l.method === 'session/set_config_option').map(l => l.params)).toEqual([
      expect.objectContaining({ configId: 'model', value: 'opus' }), expect.objectContaining({ configId: 'effort', value: 'high' }),
    ]);
    expect(rpc.some(l => l.method === 'session/resume')).toBe(false);
  });

  it.each([
    '⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 98h12m4s.',
    '⚠ Individual quota reached. Resets in 3h12m5s.',
    '⚠ failed to construct executor: plan model not specified; you must specify a valid model',
    'Agent execution error: model unreachable: dial tcp: i/o timeout',
  ])('后台问答拿到的是报错原文：返回空，不当结果（%s）', async (notice) => {
    const f = fixture('', { command: { command: process.execPath, args: [fakeAcp, `--say=${encodeURIComponent(notice)}`] } });
    expect(await f.brain.once({ system: '后台规则', prompt: '后台正文', model: 'sonnet', timeoutMs: 5000 })).toBeNull();
  });

  it('后台问答的正常结果以「⚠ 」开头：照常返回', async () => {
    const f = fixture('', { command: { command: process.execPath, args: [fakeAcp, `--say=${encodeURIComponent('⚠ 账本里有两条记录对不上。')}`] } });
    expect((await f.brain.once({ system: '后台规则', prompt: '后台正文', model: 'sonnet', timeoutMs: 5000 }))?.text).toBe('⚠ 账本里有两条记录对不上。');
  });

  it('经 MCP 端点列工具：外部连接器的不带常驻标记', async () => {
    const f = fixture(); await f.brain.startTurn(f.input('tool', { tools: [echo, { ...echo, name: 'mcp__amap__route' }] })).done;
    const tools = f.logs().find((l) => l.method === 'mcp')?.list?.tools as { name: string; _meta?: unknown }[];
    expect(tools.map((t) => [t.name, t._meta])).toEqual([['echo', { 'anthropic/alwaysLoad': true }], ['mcp__amap__route', undefined]]);
    const created = f.logs().find((l) => l.method === 'session/new')?.params as { systemPrompt: { content: { text: string }[] } };
    expect(created.systemPrompt.content[0]?.text).toContain(CLAUDE_SYSTEM_PROMPT);
  });

  it('后台权限请求不交给主人，超时或取消时丢弃未完成回复', async () => {
    const f = fixture();
    const input = { system: '后台规则', model: 'sonnet', timeoutMs: 5000 };
    expect((await f.brain.once({ ...input, prompt: 'perm' }))?.text).toBe('权限：cancelled');
    const created = f.logs().find(l => l.method === 'session/new');
    expect(created?.params).toMatchObject({ mcpServers: [], systemPrompt: { mode: 'override', content: [{ text: expect.stringContaining('后台规则') }] } });
    const controller = new AbortController();
    const running = f.brain.once({ ...input, prompt: 'hang', signal: controller.signal });
    await waitFor(() => f.logs().some(l => l.method === 'session/prompt' && l.text === 'hang'));
    controller.abort();
    expect(await running).toBeNull();
    expect(await f.brain.once({ ...input, prompt: 'hang', timeoutMs: 100 })).toBeNull();
    expect(await f.brain.once({ ...input, prompt: '普通消息', model: 'not-in-catalog' })).toBeNull();
  });

  it('流式回话、用量、额度，系统提示和隔离走 session/new', async () => {
    const f = fixture(); const r = await f.brain.startTurn(f.input('你好')).done;
    expect(r).toMatchObject({ status: 'finished', text: '你好，Banz。', lastText: '你好，Banz。', stopReason: 'stop', retry: false,
      usage: { input: 4, output: 2, cacheRead: 10, cacheWrite: 1, totalTokens: 17 }, requests: 2, peakInput: 213 });
    expect(r.quota?.length).toBeGreaterThan(0); expect(r.failure).toBeUndefined();
    expect(f.events.map((e) => e.type)).toEqual(['activity', 'message_start', 'text', 'text', 'message_end']);
    expect(texts(f.events)).toBe(r.text);
    const created = f.logs().find((l) => l.method === 'session/new')?.params as { systemPrompt: { mode: string; content: { text: string }[] };
      mcpServers: { url: string; headers: { name: string }[] }[]; _meta: { claudeCode: { options: Record<string, unknown> } } };
    expect(created.systemPrompt.mode).toBe('override');
    expect(created.systemPrompt.content[0]?.text).toBe(`${CLI_SYSTEM_PROMPT}\n\n人设`);
    expect(created.mcpServers[0]?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/web$/);
    expect(created._meta.claudeCode.options).toMatchObject({ tools: ['ToolSearch'], settingSources: [], strictMcpConfig: true, allowedTools: ['mcp__yuan__*', 'ToolSearch'] });
    const env = f.logs().find((l) => l.method === 'spawn')?.env ?? [];
    expect(env).toEqual(expect.arrayContaining(['CLAUDE_CODE_EXECUTABLE', 'CLAUDE_CODE_DISABLE_AUTO_MEMORY']));
    for (const name of ['DEEPSEEK_API_KEY', 'ANTHROPIC_API_KEY', 'TELEGRAM_BOT_TOKEN']) expect(env).not.toContain(name);
    expect(f.logs().filter((l) => l.method === 'session/set_config_option').map((l) => l.params?.value)).toEqual(['low']);
    expect(f.store.get('web')).toMatchObject({ seen_id: 'u1', seen_turn: 't1' });
  });

  it.each([false, true])('元工具从本机 MCP 端点进来，blockTool=%s', async (blocked) => {
    const f = fixture(); const r = await f.brain.startTurn(f.input('tool', { blockTool: () => blocked ? '本轮只能查' : undefined })).done;
    expect(r.status).toBe('finished');
    expect(f.events.find((e) => e.type === 'tool_end')).toMatchObject({ name: 'echo', isError: blocked });
    const mcp = f.logs().find((l) => l.method === 'mcp');
    expect(mcp).toMatchObject({ unauth: 401, init: { capabilities: { tools: {} } }, list: { tools: [{ name: 'echo' }] }, call: { isError: blocked } });
    expect(r.text).toBe(blocked ? `工具说：${mcp?.call?.content[0]?.text}` : '工具说：工具输入');
  });

  it('默认 balanced 策略下 ls -la 自动放行，不触发审批卡', async () => {
    const asks: PermissionAsk[] = [];
    const f = fixture('', { approve: async (ask) => { asks.push(ask); return { allow: false, reason: '' }; } });
    const r = await f.brain.startTurn(f.input('perm')).done;
    expect(r.text).toBe('权限：yes');
    expect(asks).toEqual([]);
  });

  it.each([true, false])('策略命中 ask 时适配器要权限交给元审批，allow=%s', async (allow) => {
    const asks: PermissionAsk[] = [];
    const askRead = () => ({ ...DEFAULT_PERMISSION_POLICY, rules: { ...DEFAULT_PERMISSION_POLICY.rules, read_cmd: 'ask' as const } });
    const f = fixture('', { policy: askRead, approve: async (ask) => { asks.push(ask); return { allow, reason: '' }; } });
    const r = await f.brain.startTurn(f.input('perm')).done;
    expect(r.text).toBe(allow ? '权限：yes' : '权限：no');
    expect(asks).toEqual([{ brain: 'claude', channel: 'web', turnId: 't1', tool: 'Bash', detail: 'ls -la' }]);
  });

  it('打断：发 session/cancel，等到 cancelled 才算停，进程留着下一轮用', async () => {
    const f = fixture(); const turn = f.brain.startTurn(f.input('slow'));
    await waitFor(() => f.events.some((e) => e.type === 'text'));
    turn.abort(); const r = await turn.done;
    expect(r).toMatchObject({ status: 'aborted', text: '慢慢说' });
    expect(f.logs().some((l) => l.method === 'session/cancel')).toBe(true);
    const pid = f.logs()[0]?.pid ?? 0; expect(alive(pid)).toBe(true);
    const next = await f.brain.startTurn(f.input('你好', { turnId: 't2', history: [{ id: 'u1', role: 'user', text: 'slow', at: 1, seq: 1 }],
      pending: [{ id: 'u2', role: 'user', text: '你好', at: 2, seq: 2 }] })).done;
    expect(next.status).toBe('finished');
    expect(new Set(f.logs().map((l) => l.pid)).size).toBe(1);
  });

  it('打断没回应：宽限到点杀进程组', async () => {
    const f = fixture(); const turn = f.brain.startTurn(f.input('hang'));
    await waitFor(() => f.events.some((e) => e.type === 'text'));
    const pid = f.logs()[0]?.pid ?? 0; const before = Date.now();
    turn.abort(); const r = await turn.done;
    expect(r.status).toBe('aborted'); expect(Date.now() - before).toBeGreaterThanOrEqual(2900);
    await waitFor(() => !alive(pid));
  });

  it.each([['ratelimit', '', 'rate_limit'], ['authfail', '', 'auth'], ['你好', 'auth', 'auth'], ['你好', 'preinit', 'spawn'], ['crash', '', 'other']] as const)(
    '%s / mode=%s 归为 %s', async (text, mode, failure) => {
      const f = fixture(mode); const r = await f.brain.startTurn(f.input(text)).done;
      expect(r).toMatchObject({ status: 'error', failure, retry: failure === 'other' });
    });

  it('第二轮只补会话没见过的那段；没有系统提示能力时不变段只塞第一条', async () => {
    const f = fixture('nosys');
    await f.brain.startTurn(f.input('第一轮独有')).done;
    const history: BrainMessage[] = [{ id: 'u1', role: 'user', text: '第一轮独有', at: 1, seq: 1 }, { id: 'a1', role: 'assistant', text: '你好，Banz。', at: 2, seq: 2, turnId: 't1' }];
    await f.brain.startTurn(f.input('第二轮', { turnId: 't2', history, pending: [{ id: 'u2', role: 'user', text: '第二轮', at: 3, seq: 3 }] })).done;
    const prompts = f.logs().filter((l) => l.method === 'session/prompt').map((l) => l.text ?? '');
    expect(prompts[0]).toContain(CLI_SYSTEM_PROMPT); expect(prompts[1]).not.toContain(CLI_SYSTEM_PROMPT);
    expect(prompts[1]).not.toContain('第一轮独有'); expect(prompts[1]).toContain('第二轮');
    expect(f.logs().filter((l) => l.method === 'session/new')).toHaveLength(1);
    expect(f.logs().find((l) => l.method === 'session/new')?.params).not.toHaveProperty('systemPrompt');
  });

  it('进程死了：下一轮起新进程接回账上的会话', async () => {
    const f = fixture();
    const crashed = await f.brain.startTurn(f.input('crash')).done; expect(crashed.failure).toBe('other');
    const sessionId = f.store.get('web')?.session_id;
    const r = await f.brain.startTurn(f.input('你好', { turnId: 't2', history: [{ id: 'u1', role: 'user', text: 'crash', at: 1, seq: 1 }],
      pending: [{ id: 'u2', role: 'user', text: '你好', at: 2, seq: 2 }] })).done;
    expect(r).toMatchObject({ status: 'finished' });
    expect(new Set(f.logs().map((l) => l.pid)).size).toBe(2);
    expect(f.logs().find((l) => l.method === 'session/resume')?.params).toMatchObject({ sessionId });
  });

  it('接不回账上的会话：开新会话把整段历史重喂', async () => {
    const f = fixture('forget');
    await f.brain.startTurn(f.input('第一轮独有')).done;
    await f.brain.close();
    const again = new AcpBrain({ kind: 'claude', dataDir: f.dir, db: f.db, bin: [process.execPath], env: { PATH: process.env.PATH, HOME: f.dir },
      command: { command: process.execPath, args: [fakeAcp, `--log=${join(f.dir, 'acp-log.jsonl')}`, '--mode=forget'] } });
    cleanups.unshift(() => again.close());
    const history: BrainMessage[] = [{ id: 'u1', role: 'user', text: '第一轮独有', at: 1, seq: 1 }, { id: 'a1', role: 'assistant', text: '你好，Banz。', at: 2, seq: 2, turnId: 't1' }];
    const r = await again.startTurn(f.input('第二轮', { turnId: 't2', history, pending: [{ id: 'u2', role: 'user', text: '第二轮', at: 3, seq: 3 }] })).done;
    expect(r.status).toBe('finished');
    expect(f.logs().filter((l) => l.method === 'session/new')).toHaveLength(2);
    expect(f.logs().filter((l) => l.method === 'session/prompt').at(-1)?.text).toContain('第一轮独有');
  });

  // 第 n 轮：之前每轮一问一答都在历史里，这一轮的来话是 text。
  const round = (n: number, text: string, asked: string[]): Partial<BrainTurnInput> => ({ turnId: `t${n}`,
    history: asked.flatMap((q, i): BrainMessage[] => [{ id: `u${i + 1}`, role: 'user', text: q, at: 2 * i + 1, seq: 2 * i + 1, turnId: `t${i + 1}` },
      { id: `a${i + 1}`, role: 'assistant', text: '你好，Banz。', at: 2 * i + 2, seq: 2 * i + 2, turnId: `t${i + 1}` }]),
    pending: [{ id: `u${n}`, role: 'user', text, at: 2 * n - 1, seq: 2 * n - 1 }] });

  it('Codex 按 usage_update 报的上下文换会话：没过线接着用，过了线下一轮开新会话从头喂', async () => {
    const f = fixture('usage', { kind: 'codex' }); const store = new SessionStore(f.db, 'codex-acp');
    expect((await f.brain.startTurn(f.input('第一轮独有', round(1, '第一轮独有', []))).done).status).toBe('finished');
    expect(store.get('web')?.input_tokens).toBe(5_000);
    await f.brain.startTurn(f.input('big', round(2, 'big', ['第一轮独有']))).done;
    expect(f.logs().filter((l) => l.method === 'session/new')).toHaveLength(1);
    expect(store.get('web')?.input_tokens).toBe(101_000);
    await f.brain.startTurn(f.input('你好', round(3, '你好', ['第一轮独有', 'big']))).done;
    expect(f.logs().filter((l) => l.method === 'session/new')).toHaveLength(2);
    expect(f.logs().filter((l) => l.method === 'session/prompt').at(-1)?.text).toContain('第一轮独有');
    expect(store.get('web')?.input_tokens).toBe(5_000);
  });

  it('握手时声明会压缩：agent 才按标准通知报压缩', async () => {
    const f = fixture(); await f.brain.startTurn(f.input('你好')).done;
    expect(f.logs().find((l) => l.method === 'initialize')?.params).toMatchObject({ clientCapabilities: { session: { compaction: {} } } });
  });

  describe.each(['claude', 'codex'] as const)('%s 自己压缩了会话', (kind) => {
    const sessionStore = (f: ReturnType<typeof fixture>) => new SessionStore(f.db, `${kind}-acp`);
    it('报压缩完成：这一轮答完，序号记空，下一轮开新会话、整段重喂', async () => {
      const f = fixture('', { kind });
      const prompt = { stable: '人设', memory: '长期记忆原文', summary: '', turn: '当前背景', system: '' };
      const r = await f.brain.startTurn(f.input('compact', { prompt, ...round(1, 'compact', []) })).done;
      expect(r).toMatchObject({ status: 'finished', text: '你好，Banz。' });
      expect(sessionStore(f).get('web')?.seen_seq).toBeNull();
      await f.brain.startTurn(f.input('第二问', { prompt, ...round(2, '第二问', ['compact']) })).done;
      expect(f.logs().filter((l) => l.method === 'session/new')).toHaveLength(2);
      expect(f.logs().filter((l) => l.method === 'session/resume')).toHaveLength(0);
      const text = f.logs().filter((l) => l.method === 'session/prompt').at(-1)?.text ?? '';
      for (const s of ['长期记忆原文', 'compact', '你好，Banz。', '第二问']) expect(text).toContain(s);
    });

    it.each(['compact-pending', 'compact-failed'])('只报进行中或失败（%s）：下一轮照旧续原会话', async (script) => {
      const f = fixture('', { kind });
      await f.brain.startTurn(f.input(script, round(1, script, []))).done;
      expect(sessionStore(f).get('web')?.seen_seq).toBe(1);
      await f.brain.startTurn(f.input('第二问', round(2, '第二问', [script]))).done;
      expect(f.logs().filter((l) => l.method === 'session/new')).toHaveLength(1);
      expect(f.logs().filter((l) => l.method === 'session/prompt').at(-1)?.text).not.toContain(script);
    });
  });

  it('这一轮失败、没报用量：会话账上沿用上一轮的真实上下文', async () => {
    const f = fixture();
    await f.brain.startTurn(f.input('你好')).done;
    expect(f.store.get('web')?.input_tokens).toBe(213);
    const r = await f.brain.startTurn(f.input('ratelimit', round(2, 'ratelimit', ['你好']))).done;
    expect(r.failure).toBe('rate_limit');
    expect(f.store.get('web')?.input_tokens).toBe(213);
  });

  it('Claude 刷新目录用独立 ACP 进程，前台仍在输出且工具和会话不变', async () => {
    const f = fixture();
    const turn = f.brain.startTurn(f.input('slow'));
    await waitFor(() => f.events.some(e => e.type === 'text'));
    const before = f.store.get('web');
    const pid = f.logs().find(l => l.method === 'session/prompt')?.pid;
    if (!pid) throw new Error('前台未启动');
    expect(await f.brain.refreshModels?.()).toContainEqual({ id: 'opus', label: 'Opus', efforts: ['high'] });
    expect(f.logs().some(l => l.method === 'session/new' && l.pid !== pid)).toBe(true);
    expect(f.logs().some(l => l.method === 'session/cancel')).toBe(false);
    expect(f.store.get('web')).toEqual(before);
    expect(alive(pid)).toBe(true);
    turn.abort();
    expect((await turn.done).status).toBe('aborted');
    const next = await f.brain.startTurn(f.input('你好', { turnId: 't2', history: [{ id: 'u1', role: 'user', text: 'slow', at: 1, seq: 1 }],
      pending: [{ id: 'u2', role: 'user', text: '你好', at: 2, seq: 2 }] })).done;
    expect(next.status).toBe('finished');
    expect(f.logs().filter(l => l.method === 'session/prompt').at(-1)?.pid).toBe(pid);
  });

  it('模型列表来自适配器；不在列表里的模型用默认', async () => {
    const f = fixture();
    expect(await f.brain.listModels()).toEqual([{ id: 'sonnet', label: 'Sonnet', efforts: ['low', 'high'] }, { id: 'opus', label: 'Opus', efforts: ['high'] }]);
    const r = await f.brain.startTurn(f.input('你好', { model: 'nope', effort: 'nope' })).done;
    expect(r.status).toBe('finished');
    // 只有列模型时切过一次 opus；这一轮的模型档位都不认识，一次没切。
    expect(f.logs().filter((l) => l.method === 'session/set_config_option').map((l) => l.params?.value)).toEqual(['opus']);
  });

  it('detect：装没装看适配器和 claude 能不能解析，登没登跑官方命令', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'yuan-acp-detect-'));
    const at = (scenario: string) => fixture('', { bin: [process.execPath, fakeClaude, `--scenario=${scenario}`, `--log-dir=${dir}`] }).brain.detect();
    expect(await at('normal')).toEqual({ ok: true });
    expect(await at('auth')).toMatchObject({ ok: false, reason: '未登录' });
    expect(await fixture('', { bin: [join(dir, 'no-claude')] }).brain.detect()).toMatchObject({ ok: false, missing: true });
  });
});

// 几十字节的真 PNG：1×1 像素。
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const pngFile = (dir: string) => { const path = join(dir, 'cat.png'); writeFileSync(path, Buffer.from(PNG, 'base64')); return path; };

describe('AcpBrain 看图', () => {
  const withImage = (f: ReturnType<typeof fixture>) => f.input('', { pending: [{ id: 'u1', role: 'user', text: '看看这张', at: 1, seq: 1, images: [{ path: pngFile(f.dir), mime: 'image/png' }] }] });
  const prompt = (f: ReturnType<typeof fixture>) => f.logs().find((l) => l.method === 'session/prompt')?.prompt ?? [];
  it('适配器报了 promptCapabilities.image：文字块后面跟 base64 图块', async () => {
    const f = fixture('image');
    expect((await f.brain.startTurn(withImage(f)).done).status).toBe('finished');
    const blocks = prompt(f);
    expect(blocks.map((b) => b.type)).toEqual(['text', 'image']);
    expect(blocks[1]).toEqual({ type: 'image', data: PNG, mimeType: 'image/png' });
    expect(blocks[0]?.text).not.toContain(blindNote(1));
  });
  it('没报收图：只有文字块，正文后面空一行补提示', async () => {
    const f = fixture();
    expect((await f.brain.startTurn(withImage(f)).done).status).toBe('finished');
    const blocks = prompt(f);
    expect(blocks.map((b) => b.type)).toEqual(['text']);
    expect(blocks[0]?.text?.endsWith(`看看这张\n\n${blindNote(1)}`)).toBe(true);
  });
});

describe('AcpBrain 协议层认证协商与降级', () => {
  const generic = (mode: string, extraArgs: string[] = []) => {
    const dir = mkdtempSync(join(tmpdir(), 'yuan-acp-auth-')); const db = new Database(':memory:');
    db.exec('CREATE TABLE turns (id TEXT PRIMARY KEY)');
    for (const m of ['0021_brain.sql', '0022_brain_picks.sql', '0030_brain_stable.sql', '0041_brain_session_view.sql', '0071_brain_session_blocks.sql']) db.exec(readFileSync(new URL('../migrations/' + m, import.meta.url), 'utf8'));
    db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)');
    const log = join(dir, 'acp-log.jsonl');
    const authFile = join(dir, 'authed');
    const brain = new AcpBrain({
      dataDir: dir, db, env: { PATH: process.env.PATH, HOME: dir },
      kind: { id: 'antigravity-acp', command: process.execPath, args: [fakeAcp, `--log=${log}`, `--mode=${mode}`, `--auth-file=${authFile}`, ...extraArgs], login: 'agy_acp_server.par' },
    });
    cleanups.push(async () => { await brain.close(); db.close(); });
    const logs = (): Log[] => readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Log);
    return { brain, dir, db, authFile, logs };
  };

  it('握手声明 auth.terminal，返回 authMethods（agent + terminal）且不再吐出裸二进制名', async () => {
    const f = generic('auth-methods');
    const a = await f.brain.detect();
    expect(a).toMatchObject({ ok: false, reason: '未登录', login: true });
    expect(a).not.toHaveProperty('command');
    expect(a.ok ? [] : a.authMethods).toEqual([
      { id: 'oauth-personal', name: 'Log in with Google', description: 'Log in with your Google account', type: 'agent' },
      { id: 'slow-oauth', name: 'Slow Google OAuth', description: 'Simulates browser wait', type: 'agent' },
      { id: 'api-key', name: 'Gemini API key', description: 'Needs GEMINI_API_KEY', type: 'agent' },
      { id: 'tui', name: 'Terminal login', type: 'terminal', command: expect.stringContaining(platform.info.os === 'windows' ? `$env:ACP_LOGIN='1'; ${platform.service.typed([process.execPath], '')}` : `ACP_LOGIN=1 ${process.execPath}`) },
    ]);
    expect((a.ok ? undefined : a.authMethods?.[3]?.command)).toContain('--login');
    expect(f.logs().find((l) => l.method === 'initialize')?.params).toMatchObject({ clientCapabilities: { session: { compaction: {} }, auth: { terminal: true } } });
  });

  it('authenticate 成功后清缓存，detect 变可用、能列出模型；失败返回结构化错误；terminal 方式拒走 authenticate', async () => {
    const f = generic('auth-methods');
    expect(await f.brain.detect()).toMatchObject({ ok: false, reason: '未登录' });
    await expect(f.brain.login?.('tui')).rejects.toThrow('不支持这种登录方式');
    await expect(f.brain.login?.('unknown-method')).rejects.toThrow('不支持这种登录方式');

    const bad = await f.brain.login?.('api-key');
    expect(await bad?.done).toBe(false);
    expect(bad?.error?.()).toContain('GEMINI_API_KEY not set');

    const ok = await f.brain.login?.('oauth-personal');
    expect(ok?.url).toBeUndefined();
    expect(await ok?.done).toBe(true);
    expect(await f.brain.detect()).toEqual({ ok: true });
    expect(await f.brain.listModels()).toEqual([{ id: 'sonnet', label: 'Sonnet', efforts: ['low', 'high'] }, { id: 'opus', label: 'Opus', efforts: ['high'] }]);
  });

  it('listModels 遇到单个模型切不动时降级保留该模型，不连累整份列表', async () => {
    const f = generic('partial-model');
    expect(await f.brain.listModels()).toEqual([
      { id: 'sonnet', label: 'Sonnet', efforts: ['low', 'high'] },
      { id: 'opus', label: 'Opus', efforts: [] },
    ]);
  });

  it('cliEnv 和 baseWorkerEnv 总是把本机回环放进 NO_PROXY/no_proxy，且保留已有项', () => {
    const c = cliEnv({ PATH: '/usr/bin', NO_PROXY: 'internal.local' }, {});
    expect(c.NO_PROXY).toBe('internal.local,127.0.0.1,localhost,::1');
    expect(c.no_proxy).toBe('internal.local,127.0.0.1,localhost,::1');
    const w = baseWorkerEnv({ PATH: '/usr/bin', no_proxy: '127.0.0.1,.corp' });
    expect(w.NO_PROXY).toBe('127.0.0.1,.corp,localhost,::1');
    expect(w.no_proxy).toBe('127.0.0.1,.corp,localhost,::1');
  });
});
