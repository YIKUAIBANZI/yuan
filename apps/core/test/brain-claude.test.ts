import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { afterEach, describe, expect, it } from 'vitest';
import { ClaudeCodeBrain } from '../src/agent/brain/claude.ts';
import type { CliBrainOptions } from '../src/agent/brain/claude.ts';
import { BrainChain } from '../src/agent/brain/chain.ts';
import { blindNote, CLAUDE_SYSTEM_PROMPT, CLI_SYSTEM_PROMPT, ROTATE_TOKENS, SessionStore, stableHash } from '../src/agent/brain/cli.ts';
import type { BrainEvent, BrainMessage, BrainTurnInput, BrainTurnResult } from '../src/agent/brain/types.ts';
import type { YuanTool } from '../src/agent/types.ts';
import { acceptInput } from '../src/agent/input.ts';
import type { Via } from '@yuan/shared';
import { yuanFixture } from './agent-helpers.ts';

// 复用 pi 已带的 TypeBox，测试不新增依赖。
const Type = createRequire(import.meta.resolve('@earendil-works/pi-ai'))('typebox') as {
  Object(properties: Record<string, unknown>): Record<string, unknown>; String(): Record<string, unknown>;
};
const required = <T>(value: T | null | undefined): T => { assert(value !== undefined && value !== null); return value; };
const fake = fileURLToPath(new URL('./fakes/fake-claude.mjs', import.meta.url));
type Log = { argv?: string[]; env?: string[]; pid?: number; stdin?: string };
const cleanups: (() => Promise<void>)[] = [];
const echo: YuanTool = { name: 'echo', label: 'echo', description: '回声', parameters: Type.Object({ text: Type.String() }),
  execute: async (_id, args) => ({ content: [{ type: 'text', text: (args as { text: string }).text }], details: {} }) };
function fixture(scenario = 'normal', overrides: Partial<CliBrainOptions> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-claude-')); const db = new Database(':memory:');
  db.exec('CREATE TABLE turns (id TEXT PRIMARY KEY)');
  for (const m of ['0021_brain.sql', '0022_brain_picks.sql', '0030_brain_stable.sql', '0041_brain_session_view.sql', '0071_brain_session_blocks.sql']) db.exec(readFileSync(new URL('../migrations/' + m, import.meta.url), 'utf8'));
  db.exec('CREATE TABLE board_sessions (id TEXT PRIMARY KEY)'); db.exec(readFileSync(new URL('../migrations/0038_settings.sql', import.meta.url), 'utf8')); db.exec(readFileSync(new URL('../migrations/0040_setting_change_turn.sql', import.meta.url), 'utf8'));
  const options = { dataDir: dir, db, env: { PATH: process.env.PATH, HOME: dir, DEEPSEEK_API_KEY: 'fake', ANTHROPIC_API_KEY: 'fake', TELEGRAM_BOT_TOKEN: 'fake' },
    bin: [process.execPath, fake, '--scenario=' + scenario, '--log-dir=' + dir], ...overrides };
  const brain = new ClaudeCodeBrain(options); const events: BrainEvent[] = []; const store = new SessionStore(db, 'claude');
  cleanups.push(async () => { await brain.close(); db.close(); });
  const pending: BrainMessage[] = [{ id: 'u1', role: 'user', text: '第一轮独有', at: 1, seq: 1 }];
  const input: BrainTurnInput = { channel: 'web', turnId: 't1', prompt: { stable: '', memory: '', summary: '', turn: '当前背景', system: '当前背景' }, history: [], pending,
    tools: [echo], blockTool: () => undefined, model: 'fake-model', effort: 'low', onEvent: (e) => { events.push(e); } };
  const logs = (channel = 'web'): Log[] => readFileSync(join(dir, 'brain', 'claude', channel, 'fake-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Log);
  return { brain, db, dir, store, input, events, logs, options };
}
function assertMessages(events: BrainEvent[], result: BrainTurnResult) {
  let open = false;
  for (const event of events) {
    if (event.type === 'message_start') { expect(open).toBe(false); open = true; }
    if (event.type === 'text') expect(open).toBe(true);
    if (event.type === 'message_end' && !event.steerId) { expect(open).toBe(true); open = false; }
  }
  expect(open).toBe(false);
  expect(result.text).toBe(events.flatMap((e) => e.type === 'text' ? [e.delta] : []).join(''));
}
const userLines = (logs: Log[]) => logs.flatMap((l) => l.stdin ? [JSON.parse(l.stdin) as { type: string; message?: { content: string } }] : []).filter((m) => m.type === 'user');
async function waitFor(predicate: () => boolean) { for (let i = 0; i < 200 && !predicate(); i++) await delay(10); expect(predicate()).toBe(true); }
afterEach(async () => { for (const close of cleanups.splice(0)) await close(); });

describe('ClaudeCodeBrain', () => {
  it('独立刷新合并并发请求，保留正在输出的会话，失败后仍能用上次的目录', async () => {
    const f = fixture('stop');
    const set = (rows: unknown[]) => writeFileSync(join(f.dir, 'models.json'), JSON.stringify(rows));
    set([{ value: 'default', displayName: 'Default (recommended)', description: 'Opus 5.6 · For complex work' }, { value: 'opus', displayName: 'Opus 5.6' }, { value: 'claude-opus-5-5', displayName: 'Opus 5.5' }]);
    expect(await f.brain.listModels()).toMatchObject([{ id: 'default', label: '默认（Opus 5.6）' }, { id: 'opus', label: 'Opus 5.6' }, { id: 'claude-opus-5-5', label: 'Opus 5.5' }]);
    const turn = f.brain.startTurn(f.input);
    await waitFor(() => f.events.some(e => e.type === 'text'));
    const pid = required(required(f.store.get('web')).pid);
    set([{ value: 'claude-opus-9-1', displayName: 'Opus 9.1' }]);
    const [a, b] = await Promise.all([f.brain.refreshModels(), f.brain.refreshModels()]);
    expect(a).toEqual(b);
    expect(a).toMatchObject([{ id: 'claude-opus-9-1', label: 'Opus 9.1' }]);
    expect(f.logs('_models').filter(l => l.argv)).toHaveLength(2);
    set([]);
    expect(await f.brain.refreshModels()).toEqual([]);
    expect(await f.brain.listModels()).toEqual(a);
    expect(f.store.get('web')?.pid).toBe(pid);
    expect(process.kill(pid, 0)).toBe(true);
    expect(f.logs().some(l => l.stdin?.includes('interrupt'))).toBe(false);
    turn.abort();
    expect((await turn.done).status).toBe('aborted');
    f.events.length = 0;
    const next = f.brain.startTurn({ ...f.input, model: required(a[0]).id, channel: 'telegram' });
    await waitFor(() => f.events.some(e => e.type === 'text'));
    expect(f.logs('telegram')[0]?.argv).toEqual(expect.arrayContaining(['--model', 'claude-opus-9-1']));
    next.abort();
    await next.done;
    f.brain.clearCache();
    expect(await f.brain.listModels()).toEqual([]);
  });
  it('流式事件、最后一条消息、usage，以及参数和环境隔离', async () => {
    const f = fixture(); const r = await f.brain.startTurn(f.input).done;
    expect(r).toMatchObject({ status: 'finished', text: '你好，Banz。收到。', lastText: '收到。', retry: false, errorStatus: null,
      usage: { input: 4, output: 2, totalTokens: 8 } });
    assertMessages(f.events, r); expect(f.events.some((e) => e.type === 'activity')).toBe(true);
    const { argv, env } = required(f.logs()[0]);
    expect(required(argv)[required(argv).indexOf('--setting-sources') + 1]).toBe('');
    expect(required(argv)[required(argv).indexOf('--tools') + 1]).toBe('ToolSearch');
    expect(argv).toEqual(expect.arrayContaining(['--strict-mcp-config', '--allowedTools', 'mcp__yuan__*,ToolSearch', '--system-prompt', CLI_SYSTEM_PROMPT,
      '--input-format', 'stream-json', '--output-format', '--verbose', '--permission-prompt-tool', 'stdio', '--model', 'fake-model', '--effort', 'low',
      '--exclude-dynamic-system-prompt-sections', '--disable-slash-commands']));
    expect(JSON.parse(required(required(argv)[required(argv).indexOf('--mcp-config') + 1]))).toEqual({ mcpServers: { yuan: { type: 'sdk', name: 'yuan' } } });
    expect(env).toContain('CLAUDE_CODE_DISABLE_AUTO_MEMORY');
    for (const name of ['DEEPSEEK_API_KEY', 'ANTHROPIC_API_KEY', 'TELEGRAM_BOT_TOKEN']) expect(env).not.toContain(name);
    expect(f.store.get('web')).toMatchObject({ seen_id: 'u1', seen_turn: 't1', injected: required(required(userLines(f.logs())[0]).message).content.length });
  });
  it.each([false, true])('元工具往返，blockTool=%s', async (blocked) => {
    const f = fixture('tool'); f.input.blockTool = () => blocked ? '本轮只能查' : undefined;
    const r = await f.brain.startTurn(f.input).done; assertMessages(f.events, r);
    expect(f.events.map((e) => e.type)).toContain('tool_start');
    expect(f.events.find((e) => e.type === 'tool_end')).toMatchObject({ name: 'echo', isError: blocked });
    const replies = f.logs().flatMap((l) => l.stdin ? [JSON.parse(l.stdin)] : []);
    expect(replies.find((m) => m.response?.request_id === 'req-4').response.response.mcp_response.result)
      .toMatchObject({ content: [{ type: 'text', text: blocked ? expect.stringContaining('本轮只能查') : '工具输入' }], isError: blocked });
    expect(replies.find((m) => m.response?.request_id === 'req-2').response.response.mcp_response.result.tools[0].name).toBe('echo');
    expect(replies.find((m) => m.response?.request_id === 'req-1').response.response.mcp_response.result.capabilities).toEqual({ tools: {} });
    expect(replies.find((m) => m.response?.request_id === 'notify').response.response.mcp_response.id).toBe(0);
    expect(replies.find((m) => m.response?.request_id === 'req-3').response.response.mcp_response.error.code).toBe(-32601);
  });
  it('外部连接器的工具用到再加载，元自带的和浏览器、Chrome、电脑操控常驻', async () => {
    const f = fixture('tool');
    f.input.tools = [echo, ...['mcp__notes__search', 'mcp__browser__open', 'mcp__chrome__click', 'mcp__computer__screenshot'].map((name) => ({ ...echo, name }))];
    await f.brain.startTurn(f.input).done;
    const listed = f.logs().flatMap((l) => l.stdin ? [JSON.parse(l.stdin)] : []).find((m) => m.response?.request_id === 'req-2')
      .response.response.mcp_response.result.tools as { name: string; _meta?: Record<string, unknown> }[];
    expect(listed.map((t) => [t.name, t._meta?.['anthropic/alwaysLoad'] === true])).toEqual([
      ['echo', true], ['mcp__notes__search', false], ['mcp__browser__open', true], ['mcp__chrome__click', true], ['mcp__computer__screenshot', true]]);
    // 有不常驻的工具，CLI 才有 ToolSearch，提示里才提。
    const argv = required(required(f.logs()[0]).argv);
    expect(argv[argv.indexOf('--system-prompt') + 1]).toBe(CLAUDE_SYSTEM_PROMPT);
  });
  it('元自带里少用的工具也用到再加载，其余常驻', async () => {
    const rare = ['change_setting', 'undo_setting', 'propose_skill', 'read_activity', 'delegate_external_ai', 'track_external_ai', 'intro', 'accept_task', 'land_task',
      'list_origins', 'consolidate_now', 'propose_forget', 'read_memory', 'list_learned', 'undo_learned', 'cancel_plan', 'list_worker_tools'];
    const often = ['bash', 'read_file', 'write_file', 'web_fetch', 'web_search', 'skill', 'recall', 'remember', 'dispatch_task', 'list_tasks', 'get_task', 'steer_task', 'send_file'];
    const f = fixture('tool');
    f.input.tools = [echo, ...[...rare, ...often].map((name) => ({ ...echo, name }))];
    await f.brain.startTurn(f.input).done;
    const listed = f.logs().flatMap((l) => l.stdin ? [JSON.parse(l.stdin)] : []).find((m) => m.response?.request_id === 'req-2')
      .response.response.mcp_response.result.tools as { name: string; _meta?: Record<string, unknown> }[];
    const resident = (want: boolean) => listed.filter((t) => (t._meta?.['anthropic/alwaysLoad'] === true) === want).map((t) => t.name);
    expect(resident(false)).toEqual(rare);
    expect(resident(true)).toEqual(['echo', ...often]);
  });
  it.each(['stop', 'hang'])('打断 %s，保留未完成轮游标，进程退出', async (scenario) => {
    const f = fixture(scenario); const turn = f.brain.startTurn(f.input);
    await waitFor(() => f.events.some((e) => e.type === 'text')); const pid = required(required(f.store.get('web')).pid);
    const before = Date.now(); turn.abort(); const r = await turn.done;
    expect(r.status).toBe('aborted'); assertMessages(f.events, r); expect(required(f.store.get('web')).seen_turn).toBeNull();
    if (scenario === 'hang') expect(Date.now() - before).toBeGreaterThanOrEqual(2900);
    await waitFor(() => required(f.store.get('web')).pid === null);
    await delay(30); expect(() => process.kill(pid, 0)).toThrow();
    expect(f.logs().some((l) => l.stdin?.includes('"subtype":"interrupt"'))).toBe(true);
  }, 10_000);
  it('崩溃后保留会话行，下轮用 resume；中途文字不丢', async () => {
    const f = fixture('crash'); const r = await f.brain.startTurn(f.input).done;
    expect(r).toMatchObject({ status: 'error', failure: 'other', retry: true, text: '你好' }); assertMessages(f.events, r);
    expect(f.store.get('web')).toMatchObject({ pid: null, seen_id: 'u1', seen_turn: null });
    f.input.history = f.input.pending; f.input.pending = [{ id: 'u2', role: 'user', text: '第二轮', at: 2, seq: 2 }];
    await f.brain.startTurn(f.input).done;
    expect(required(f.logs().filter((l) => l.argv).at(-1)).argv).toContain('--resume');
  });
  it.each([['ratelimit', 'rate_limit'], ['auth', 'auth'], ['preinit', 'spawn'], ['error', 'other']])('失败分类 %s', async (scenario, failure) => {
    const f = fixture(scenario); expect(await f.brain.startTurn(f.input).done).toMatchObject({ status: 'error', failure, retry: failure === 'other', errorStatus: null });
  });
  it.each(['says-401', 'says-ratelimit'])('CLI 报成功、正文提到报错词（%s）：照常完成，不算失败', async (scenario) => {
    const f = fixture(scenario); const r = await f.brain.startTurn(f.input).done;
    expect(r.status).toBe('finished'); expect(r).not.toHaveProperty('failure'); expect(r.text).toContain(scenario === 'says-401' ? '401' : 'rate limit');
  });
  it('CLI 报成功、正文提到 No conversation found：不重开会话', async () => {
    const f = fixture('says-noconv'); f.store.save('web', { session_id: 'old', seen_id: 'old', seen_turn: 't0', injected: 1, pid: null, stable: stableHash(''), memory_hash: stableHash(''), input_tokens: null, seen_seq: 1 });
    f.input.history = [{ id: 'old', role: 'user', text: '旧话', at: 0, seq: 1 }];
    const r = await f.brain.startTurn(f.input).done;
    expect(r.status).toBe('finished'); expect(f.logs().filter((l) => l.argv)).toHaveLength(1); expect(userLines(f.logs())).toHaveLength(1);
  });
  it('ENOENT 是 spawn，detect 给安装命令', async () => {
    const f = fixture('normal', { bin: ['/no-such-yuan-claude'] });
    expect(await f.brain.startTurn(f.input).done).toMatchObject({ status: 'error', failure: 'spawn', retry: false });
    expect(await f.brain.detect()).toEqual({ ok: false, reason: '未安装', command: 'curl -fsSL https://claude.ai/install.sh | bash', missing: true });
  });
  it('第二轮只补增量，背景每轮更新，复用同一进程', async () => {
    const f = fixture(); await f.brain.startTurn(f.input).done;
    f.input.history = [...f.input.pending, { id: 'a1', role: 'assistant', text: '第一轮回复', at: 2, seq: 2, turnId: 't1' },
      { id: 'other', role: 'user', text: '别的渠道增量', at: 3, seq: 3 }];
    f.input.pending = [{ id: 'u2', role: 'user', text: '第二轮独有', at: 4, seq: 4 }]; f.input.turnId = 't2';
    await f.brain.startTurn(f.input).done;
    const users = userLines(f.logs()); expect(users).toHaveLength(2);
    expect(required(required(users[1]).message).content).toContain('<元·本轮背景>'); expect(required(required(users[1]).message).content).toContain('别的渠道增量');
    expect(required(required(users[1]).message).content).toContain('第二轮独有'); expect(required(required(users[1]).message).content).not.toContain('第一轮');
    expect(f.logs().filter((l) => l.argv)).toHaveLength(1); expect(required(f.store.get('web')).seen_turn).toBe('t2');
  });
  it('CLI 自己压缩了会话：这一轮照常答完，序号记空，下一轮不带 --resume、整段重喂', async () => {
    const f = fixture('compact'); f.input.prompt = { stable: '', memory: '长期记忆原文', summary: '', turn: '当前背景', system: '当前背景' };
    const r = await f.brain.startTurn(f.input).done;
    expect(r).toMatchObject({ status: 'finished', text: '你好，Banz。收到。' }); assertMessages(f.events, r);
    expect(required(f.store.get('web')).seen_seq).toBeNull();
    f.input.history = [...f.input.pending, { id: 'a1', role: 'assistant', text: '第一轮回复', at: 2, seq: 2, turnId: 't1' }];
    f.input.pending = [{ id: 'u2', role: 'user', text: '第二轮独有', at: 3, seq: 3 }]; f.input.turnId = 't2';
    await f.brain.startTurn(f.input).done;
    const boots = f.logs().filter((l) => l.argv); expect(boots).toHaveLength(2);
    expect(required(boots[1]).argv).not.toContain('--resume');
    const text = required(userLines(f.logs())[1]?.message).content;
    for (const s of ['长期记忆原文', '第一轮独有', '第一轮回复', '第二轮独有']) expect(text).toContain(s);
  });
  it('压缩的同一轮里还插了话：两句都答完才收尾', async () => {
    const f = fixture('compact-steer'); const turn = f.brain.startTurn(f.input);
    await waitFor(() => f.events.some((e) => e.type === 'text'));
    turn.steer('steer1', '插话', 9);
    const r = await turn.done; assertMessages(f.events, r);
    expect(r).toMatchObject({ status: 'finished', text: '你好你好' });
  });
  it.each(['resume-missing', 'resume-stderr'])('%s 只重来一次 fresh', async (scenario) => {
    const f = fixture(scenario); f.store.save('web', { session_id: 'gone', seen_id: 'old', seen_turn: 't0', injected: 42, pid: null, stable: stableHash(''), memory_hash: stableHash(''), input_tokens: null, seen_seq: 1 });
    f.input.history = [{ id: 'old', role: 'user', text: '旧历史必须重放', at: 0, seq: 1 }];
    const r = await f.brain.startTurn(f.input).done;
    expect(r.status).toBe('finished'); expect(f.logs().filter((l) => l.argv)).toHaveLength(2);
    const users = userLines(f.logs()); expect(required(required(users[0]).message).content).not.toContain('旧历史必须重放');
    expect(required(required(users[1]).message).content).toContain('旧历史必须重放');
    expect(required(f.store.get('web')).session_id).not.toBe('gone'); assertMessages(f.events, r);
  });
  it('插话写入即确认，等所有 result，seen_id 和 injected 计入插话', async () => {
    const f = fixture('steer'); const turn = f.brain.startTurn(f.input);
    await waitFor(() => f.events.some((e) => e.type === 'text'));
    const initial = required(f.store.get('web')).injected; turn.steer('steer1', '插话', 9);
    expect(f.events).toContainEqual({ type: 'message_end', steerId: 'steer1' });
    let ended = false; void turn.done.then(() => { ended = true; }); await delay(100); expect(ended).toBe(false);
    const r = await turn.done; assertMessages(f.events, r); expect(r.text).toBe('你好你好');
    expect(f.store.get('web')).toMatchObject({ seen_id: 'steer1', injected: initial + 2 }); expect(userLines(f.logs())).toHaveLength(2);
  });
  it('出字时连插两句，照样答完：两句并成一轮，不干等', async () => {
    const f = fixture('steer'); const turn = f.brain.startTurn(f.input);
    await waitFor(() => f.events.some((e) => e.type === 'text'));
    turn.steer('steer1', '插话一', 9); turn.steer('steer2', '插话二', 10);
    const r = await turn.done; assertMessages(f.events, r);
    expect(r).toMatchObject({ status: 'finished', text: '你好你好' }); expect(f.store.get('web')).toMatchObject({ seen_id: 'steer2' });
  });
  it('插话正好是 CLI 的内置命令：当普通话送进去，照样答完', async () => {
    const f = fixture('steer'); const turn = f.brain.startTurn(f.input);
    await waitFor(() => f.events.some((e) => e.type === 'text'));
    turn.steer('steer1', '/help', 9);
    expect(await turn.done).toMatchObject({ status: 'finished', text: '你好你好' });
    expect(userLines(f.logs()).at(-1)?.message?.content).toBe('\n/help');
  });
  it('启动前插话未确认，立即 abort 不确认插话', async () => {
    const f = fixture(); const turn = f.brain.startTurn(f.input); turn.abort(); turn.steer('early', '过早', 1);
    expect((await turn.done).status).toBe('aborted'); expect(f.events.some((e) => e.type === 'message_end' && e.steerId)).toBe(false);
  });
  it('更换模型/档位 resume，上下文超线换会话，close 清 pid', async () => {
    const f = fixture(); await f.brain.startTurn(f.input).done; const session = required(f.store.get('web')).session_id;
    f.input.history = f.input.pending; f.input.model = 'simple'; f.input.effort = 'high'; await f.brain.startTurn(f.input).done;
    expect(required(f.logs().filter((l) => l.argv)[1]).argv).toEqual(expect.arrayContaining(['--resume', session, '--model', 'simple', '--effort', 'high']));
    f.store.save('web', { ...required(f.store.get('web')), input_tokens: ROTATE_TOKENS + 1 }); await f.brain.startTurn(f.input).done;
    expect(required(f.logs().filter((l) => l.argv)[2]).argv).not.toContain('--resume');
    await f.brain.close(); expect(required(f.store.get('web')).pid).toBeNull();
  });
  it.each([undefined, false, true])('审批 allow=%s，缺省拒绝，detail 是完整的命令', async (allow) => {
    const asks: unknown[] = [];
    const askAll = () => ({ preset: 'custom' as const, allow_tmp_delete: true, rules: { read_cmd: 'ask' as const, write_cmd: 'ask' as const, delete: 'ask' as const, push: 'ask' as const, merge: 'ask' as const, publish: 'ask' as const, deploy: 'ask' as const, external_send: 'ask' as const, privilege: 'ask' as const, credentials: 'deny' as const } });
    const f = fixture('permission', { policy: askAll, ...(allow === undefined ? {} : { approve: async (ask, signal) => {
      asks.push(ask); expect(signal.aborted).toBe(false); return { allow, reason: '审批理由' };
    } }) });
    const r = await f.brain.startTurn(f.input).done; expect(r.text).toBe(allow ? 'allow' : 'deny');
    if (allow !== undefined) expect(asks).toEqual([{ brain: 'claude', channel: 'web', turnId: 't1', tool: 'Bash', detail: 'echo ' + 'a'.repeat(600) }]);
    const reply = required(required(f.logs().find((l) => l.stdin?.includes('"request_id":"permit"'))).stdin);
    expect(reply).toContain(allow ? 'updatedInput' : allow === undefined ? '元没批' : '审批理由');
  });
  it('默认 balanced 策略下只读 echo 自动放行，不弹审批卡', async () => {
    const asks: unknown[] = [];
    const f = fixture('permission', { approve: async (ask) => { asks.push(ask); return { allow: false, reason: '不应弹出' }; } });
    const r = await f.brain.startTurn(f.input).done;
    expect(r.text).toBe('allow');
    expect(asks).toEqual([]);
  });
  it('detect/health 只用官方命令；模型握手只跑一次且不发 user', async () => {
    const f = fixture(); expect(await f.brain.detect()).toEqual({ ok: true }); expect(await f.brain.health()).toEqual({ ok: true });
    const authLogs = readFileSync(join(f.dir, 'fake-log.jsonl'), 'utf8'); expect(authLogs).toContain('auth'); expect(authLogs).toContain('--json');
    expect(await f.brain.listModels()).toEqual([{ id: 'fake-model', label: '假模型', efforts: ['low', 'high'] }, { id: 'simple', label: '简单', efforts: [] }]);
    await f.brain.listModels(); expect(f.logs('_models').filter((l) => l.argv)).toHaveLength(1); expect(userLines(f.logs('_models'))).toHaveLength(0);
    const auth = fixture('auth'); expect(await auth.brain.detect()).toEqual({ ok: false, reason: '未登录', command: 'claude' });
  });
  it('现读额度：问 CLI 自己、不发用户消息；没有订阅额度的给空', async () => {
    const f = fixture();
    expect(await f.brain.readQuota()).toMatchObject([
      { window: 'five_hour', windowMins: 300, usedPct: 15, resetsAt: expect.stringMatching(/Z$/) },
      { window: 'seven_day', windowMins: 10080, usedPct: 36 }]);
    expect(userLines(f.logs('_quota'))).toHaveLength(0);
    expect(await fixture('no-plan').brain.readQuota()).toEqual([]);
    expect(await fixture('preinit').brain.readQuota()).toEqual([]);
  });

  it('模型握手可回答轮外 MCP 请求，工具列表为空', async () => {
    const f = fixture('models-mcp'); expect(await f.brain.listModels()).toHaveLength(2);
    const reply = required(f.logs('_models').find((l) => l.stdin?.includes('"request_id":"req-2"'))).stdin;
    expect(JSON.parse(required(reply)).response.response.mcp_response.result.tools).toEqual([]);
  });
  it('fresh 仍找不到会话时不再重试', async () => {
    const f = fixture('resume-always-missing');
    f.store.save('web', { session_id: 'gone', seen_id: 'old', seen_turn: 't0', injected: 1, pid: null, stable: stableHash(''), memory_hash: stableHash(''), input_tokens: null, seen_seq: 1 });
    f.input.history = [{ id: 'old', role: 'user', text: '旧话', at: 0, seq: 1 }];
    expect(await f.brain.startTurn(f.input).done).toMatchObject({ status: 'error', failure: 'other', retry: true });
    expect(f.logs().filter((l) => l.argv)).toHaveLength(2);
  });
  it('close 结束正在运行的轮并清掉 pid', async () => {
    const f = fixture('hang'); const turn = f.brain.startTurn(f.input);
    await waitFor(() => f.events.some((e) => e.type === 'text')); const pid = required(f.store.get('web')).pid;
    await f.brain.close(); expect((await turn.done).status).toBe('aborted');
    expect(required(f.store.get('web')).pid).toBeNull(); expect(() => process.kill(required(pid), 0)).toThrow();
  });

});

describe('前台提速：不变段只给一次、默认快档、预热', () => {
  const soul = '我是元·人设原文'; const agents = '规矩原文·先说结论';
  const prompt = (stable: string, scene: string) => ({ stable, memory: '', summary: '', turn: `记忆块\n\n${scene}`, system: `${stable}\n\n记忆块\n\n${scene}` });
  const systemArg = (l: Log) => required(required(l.argv)[required(l.argv).indexOf('--system-prompt') + 1]);
  const next = (f: ReturnType<typeof fixture>, id: string, turnId: string) => {
    const top = Math.max(...f.input.history.map((m) => m.seq), ...f.input.pending.map((m) => m.seq));
    f.input.history = [...f.input.history, ...f.input.pending, { id: 'a-' + turnId, role: 'assistant', text: '回复', at: 2, seq: top + 1, turnId: f.input.turnId }];
    f.input.pending = [{ id, role: 'user', text: id, at: 3, seq: top + 2 }]; f.input.turnId = turnId;
  };
  it('连接器接上或断开，工具名变了：换进程重拉清单，接回原会话只补增量；只改描述不换', async () => {
    const f = fixture('models-mcp'); expect((await f.brain.startTurn(f.input).done).status).toBe('finished');
    const lists = () => f.logs().flatMap((l) => {
      const m = l.stdin ? JSON.parse(l.stdin) as { response?: { request_id: string; response: { mcp_response: { result: { tools: { name: string }[] } } } } } : undefined;
      return m?.response?.request_id === 'req-2' ? [m.response.response.mcp_response.result.tools.map((t) => t.name)] : [];
    });
    const session = required(f.store.get('web')).session_id;
    next(f, 'u2', 't2'); f.input.tools = [{ ...echo, description: '回声·工人手上 3 件' }]; expect((await f.brain.startTurn(f.input).done).status).toBe('finished');
    expect(f.logs().filter((l) => l.argv)).toHaveLength(1);
    next(f, 'u3', 't3'); f.input.tools = [echo, { ...echo, name: 'mcp__amap__route' }]; expect((await f.brain.startTurn(f.input).done).status).toBe('finished');
    const boots = f.logs().filter((l) => l.argv); expect(boots).toHaveLength(2);
    expect(required(boots[1]).argv).toEqual(expect.arrayContaining(['--resume', session]));
    expect(required(userLines(f.logs()).at(-1)?.message).content).not.toContain('第一轮独有');
    next(f, 'u4', 't4'); f.input.tools = [echo]; expect((await f.brain.startTurn(f.input).done).status).toBe('finished');
    expect(lists()).toEqual([['echo'], ['echo', 'mcp__amap__route'], ['echo']]);
  });
  it('不变段进启动参数的系统提示，用户消息只带记忆块和现场', async () => {
    const f = fixture(); f.input.prompt = prompt(`${soul}\n\n${agents}`, '现场：第一轮');
    await f.brain.startTurn(f.input).done;
    next(f, 'u2', 't2'); f.input.prompt = prompt(`${soul}\n\n${agents}`, '现场：第二轮'); await f.brain.startTurn(f.input).done;
    const boots = f.logs().filter((l) => l.argv); expect(boots).toHaveLength(1);
    expect(systemArg(required(boots[0]))).toBe(`${CLI_SYSTEM_PROMPT}\n\n${soul}\n\n${agents}`);
    const users = userLines(f.logs()).map((u) => required(u.message).content); expect(users).toHaveLength(2);
    for (const text of users) { expect(text).not.toContain(soul); expect(text).not.toContain(agents); }
    expect(users[1]).toContain('现场：第二轮'); expect(users[1]).toContain('记忆块'); expect(users[1]).toContain('u2');
  });
  it('改了人设：下一轮起新会话，不带 --resume，系统提示是新文字', async () => {
    const f = fixture(); f.input.prompt = prompt(soul, '现场'); await f.brain.startTurn(f.input).done;
    next(f, 'u2', 't2'); f.input.prompt = prompt('我是元·改过的人设', '现场'); await f.brain.startTurn(f.input).done;
    const boots = f.logs().filter((l) => l.argv); expect(boots).toHaveLength(2);
    expect(required(boots[1]).argv).not.toContain('--resume'); expect(systemArg(required(boots[1]))).toContain('我是元·改过的人设');
    expect(systemArg(required(boots[1]))).not.toContain(soul);
    // 新会话没见过之前的话，得整段补上。
    expect(required(userLines(f.logs())[1]?.message).content).toContain('第一轮独有');
    expect(required(f.store.get('web')).stable).toBe(stableHash('我是元·改过的人设'));
  });
  it('没选过模型：报 [opus, sonnet, haiku] 用 sonnet、档位 low；选过的照选的', async () => {
    const f = fixture('three-models'); const chain = new BrainChain(f.db, { claude: f.brain });
    cleanups.push(() => chain.close());
    expect(await chain.link('claude')).toMatchObject({ model: 'sonnet', effort: 'low', provider: 'claude' });
    const { links } = await chain.links(new Map()); const link = required(links[0]);
    f.input.model = link.model; if (link.effort) f.input.effort = link.effort; else delete f.input.effort;
    await f.brain.startTurn(f.input).done;
    expect(required(f.logs().find((l) => l.argv)).argv).toEqual(expect.arrayContaining(['--model', 'sonnet', '--effort', 'low']));
    chain.setPick('claude', { model: 'opus', effort: null });
    const picked = await chain.link('claude'); expect(picked).toMatchObject({ model: 'opus' }); expect(picked).not.toHaveProperty('effort');
  });
  it('预热：账上那段会话先起好、做完初始化、不发话；下一轮复用这个进程', async () => {
    const f = fixture(); const stable = `${soul}\n\n${agents}`;
    f.store.save('web', { session_id: 'session-old', seen_id: 'old', seen_turn: null, injected: 10, pid: null, stable: stableHash(stable), memory_hash: stableHash(''), input_tokens: null, seen_seq: 1 });
    await f.brain.warm({ channel: 'web', model: 'fake-model', effort: 'low', stable, tools: [echo] });
    const warmed = f.logs(); expect(warmed.filter((l) => l.argv)).toHaveLength(1);
    expect(required(warmed[0]).argv).toEqual(expect.arrayContaining(['--resume', 'session-old']));
    expect(systemArg(required(warmed[0]))).toContain(soul);
    expect(warmed.some((l) => l.stdin?.includes('"subtype":"initialize"'))).toBe(true); expect(userLines(warmed)).toHaveLength(0);
    expect(required(f.store.get('web')).pid).toBe(required(warmed[0]).pid);
    f.input.history = [{ id: 'old', role: 'user', text: '旧话', at: 0, seq: 1 }]; f.input.prompt = prompt(stable, '现场');
    expect((await f.brain.startTurn(f.input).done).status).toBe('finished');
    expect(f.logs().filter((l) => l.argv)).toHaveLength(1); expect(userLines(f.logs())).toHaveLength(1);
    expect(required(userLines(f.logs())[0]?.message).content).not.toContain('旧话');
  });
  it('预热时不变段已经变了：起空会话，下一轮新会话正好接上', async () => {
    const f = fixture();
    f.store.save('web', { session_id: 'session-old', seen_id: 'old', seen_turn: null, injected: 10, pid: null, stable: stableHash('旧人设'), memory_hash: stableHash(''), input_tokens: null, seen_seq: 1 });
    await f.brain.warm({ channel: 'web', model: 'fake-model', effort: 'low', stable: soul, tools: [echo] });
    expect(required(f.logs()[0]).argv).not.toContain('--resume');
    f.input.history = [{ id: 'old', role: 'user', text: '旧话', at: 0, seq: 1 }]; f.input.prompt = prompt(soul, '现场');
    await f.brain.startTurn(f.input).done;
    expect(f.logs().filter((l) => l.argv)).toHaveLength(1); expect(required(userLines(f.logs())[0]?.message).content).toContain('旧话');
  });
  it('core 重启：排第一的 Claude 只把最近说过话的那个渠道预热，主人开口直接用', async () => {
    const f = yuanFixture({ brains: {} });
    mkdirSync(join(f.dataDir, 'soul'), { recursive: true }); writeFileSync(join(f.dataDir, 'soul', 'SOUL.md'), soul);
    const options = { dataDir: f.dataDir, db: f.ledger.db, env: { PATH: process.env.PATH }, bin: [process.execPath, fake, '--scenario=normal', `--log-dir=${f.dataDir}`] };
    const boot = () => {
      const y = f.open({ brains: { claude: new ClaudeCodeBrain(options) } });
      y.chain.setPick('claude', { model: 'fake-model', effort: 'low' }); y.chain.setChain(['claude', 'codex', 'deepseek']); return y;
    };
    const say = (y: ReturnType<typeof boot>, text: string, via: Via) => acceptInput({ writer: f.writer, ledger: f.ledger, yuan: y }, { source: 'chat', via, text });
    const logs = (channel: Via): Log[] => readFileSync(join(f.dataDir, 'brain', 'claude', channel, 'fake-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Log);
    const first = boot();
    say(first, '网页说一句', 'web'); await first.settled(); say(first, '电报说一句', 'telegram'); await first.settled();
    await first.close();
    const web = logs('web').length; const before = logs('telegram').length;
    const again = boot(); await again.warm();
    expect(logs('web')).toHaveLength(web);
    const warmed = logs('telegram').slice(before);
    expect(warmed.filter((l) => l.argv)).toHaveLength(1); expect(systemArg(required(warmed[0]))).toContain(soul);
    expect(warmed.some((l) => l.stdin?.includes('"subtype":"initialize"'))).toBe(true); expect(userLines(warmed)).toHaveLength(0);
    say(again, '重启后第一句', 'telegram'); await again.settled();
    const after = logs('telegram').slice(before);
    expect(after.filter((l) => l.argv)).toHaveLength(1); expect(userLines(after)).toHaveLength(1);
    expect(f.replies().at(-1)).toMatchObject({ text: '你好，Banz。\n\n收到。' });
  });
  it('排第一的是 DeepSeek，或账上没有会话：不预热', async () => {
    const f = yuanFixture({ brains: {} });
    const options = { dataDir: f.dataDir, db: f.ledger.db, env: { PATH: process.env.PATH }, bin: [process.execPath, fake, '--scenario=normal', `--log-dir=${f.dataDir}`] };
    const y = f.open({ brains: { claude: new ClaudeCodeBrain(options) } }); y.chain.setPick('claude', { model: 'fake-model', effort: 'low' });
    new SessionStore(f.ledger.db, 'claude').save('web', { session_id: 's', seen_id: null, seen_turn: null, injected: 0, pid: null, stable: null, memory_hash: null, input_tokens: null, seen_seq: null });
    await y.warm(); y.chain.setChain(['claude', 'codex', 'deepseek']); f.ledger.db.prepare('DELETE FROM brain_sessions').run(); await y.warm();
    expect(() => readFileSync(join(f.dataDir, 'brain', 'claude', 'web', 'fake-log.jsonl'))).toThrow();
  });
});

describe('量具：一轮里请求了几次、单次请求多大', () => {
  it('Claude 一轮三次请求：model_calls 记 requests = 3、peak = 最大那次的总输入；没报用量的轮两列留空', async () => {
    const f = yuanFixture({ brains: {} });
    const brain = (scenario: string) => new ClaudeCodeBrain({ dataDir: f.dataDir, db: f.ledger.db, env: { PATH: process.env.PATH },
      bin: [process.execPath, fake, `--scenario=${scenario}`, `--log-dir=${f.dataDir}`] });
    const rows = () => f.ledger.db.prepare("SELECT requests, peak_input_tokens, input_tokens FROM model_calls WHERE role = 'brain' ORDER BY id").all();
    for (const scenario of ['requests', 'normal']) {
      const y = f.open({ brains: { claude: brain(scenario) } });
      y.chain.setPick('claude', { model: 'fake-model', effort: 'low' }); y.chain.setChain(['claude', 'codex', 'deepseek']);
      acceptInput({ writer: f.writer, ledger: f.ledger, yuan: y }, { source: 'chat', via: 'web', text: '问一句' }); await y.settled(); await y.close();
    }
    // result 里的 usage 是整轮合计（替身报 6），不受这两列影响。
    expect(rows()).toEqual([{ requests: 3, peak_input_tokens: 300, input_tokens: 6 }, { requests: null, peak_input_tokens: null, input_tokens: 6 }]);
  });
});

// 几十字节的真 PNG：1×1 像素。
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const pngFile = (dir: string) => { const path = join(dir, 'cat.png'); writeFileSync(path, Buffer.from(PNG, 'base64')); return path; };

describe('ClaudeCodeBrain 看图', () => {
  it('带图的这一轮：用户消息换成内容块数组，base64 图块在前、文字在后', async () => {
    const f = fixture();
    const input = { ...f.input, pending: [{ id: 'u1', role: 'user' as const, text: '看看这张', at: 1, seq: 1, images: [{ path: pngFile(f.dir), mime: 'image/png' }] }] };
    expect((await f.brain.startTurn(input).done).status).toBe('finished');
    const content = required(userLines(f.logs())[0]?.message).content as unknown as { type: string; text?: string }[];
    expect(content).toEqual([{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } }, { type: 'text', text: expect.stringContaining('看看这张') }]);
    expect(content[1]?.text).not.toContain(blindNote(1));
  });
});

describe('ClaudeCodeBrain once（整理记忆等一次性问答）', () => {
  const ask = { system: '系统规格', prompt: '这是正文', model: 'fake-model', effort: 'high', timeoutMs: 10_000 };
  it('正常回复：文字和用量对得上，模型、档位、系统提示、正文都到了 CLI', async () => {
    const f = fixture();
    const r = required(await f.brain.once(ask));
    expect(r.text).toBe('整理好了');
    expect(r.usage).toMatchObject({ input: 4, output: 2, cacheRead: 1, cacheWrite: 1, totalTokens: 8 });
    const seen = f.logs('background');
    expect(seen.find((l) => l.argv?.includes('-p'))?.argv).toEqual(expect.arrayContaining(['--model', 'fake-model', '--effort', 'high']));
    expect(seen.find((l) => 'once' in l)).toMatchObject({ once: { body: '这是正文', system: '系统规格' } });
  });
  it('没给模型和档位就不带这两个参数', async () => {
    const f = fixture();
    await f.brain.once({ system: 's', prompt: 'p', model: '', timeoutMs: 10_000 });
    const argv = required(f.logs('background').find((l) => l.argv?.includes('-p'))?.argv);
    expect(argv).not.toContain('--model'); expect(argv).not.toContain('--effort');
  });
  it.each(['once-error', 'once-garbage'])('CLI 没正常收尾（%s）：给 null', async (scenario) => {
    const f = fixture(scenario);
    expect(await f.brain.once(ask)).toBeNull();
  });
  it('工具跑着时插话：被并进这一轮，只出一个 result 也正常收尾，不等超时', async () => {
    let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
    const slow: YuanTool = { ...echo, execute: async (id, args, ...rest) => { await gate; return echo.execute(id, args, ...rest); } };
    const f = fixture('absorb');
    const turn: ReturnType<typeof f.brain.startTurn> = f.brain.startTurn({ ...f.input, tools: [slow], onEvent: (e) => { f.events.push(e); if (e.type === 'tool_start') { turn.steer('s1', '插话', 2); setTimeout(release, 50); } } });
    const t0 = Date.now(); const r = await turn.done;
    expect(r).toMatchObject({ status: 'finished', text: '工具输入' }); expect(Date.now() - t0).toBeLessThan(5000);
    expect(f.events).toContainEqual({ type: 'message_end', steerId: 's1' });
  });
});
