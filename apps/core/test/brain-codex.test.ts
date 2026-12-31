import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CodexBrain } from '../src/agent/brain/codex.ts';
import type { CliBrainOptions } from '../src/agent/brain/codex.ts';
import { blindNote, CLI_SYSTEM_PROMPT, SessionStore, stableHash, turnMessage } from '../src/agent/brain/cli.ts';
import * as proc from '../src/agent/brain/proc.ts';
import type { Approver, BrainEvent, BrainTurnInput, BrainTurnResult } from '../src/agent/brain/types.ts';
import type { YuanTool } from '../src/agent/types.ts';

const fake = fileURLToPath(new URL('./fakes/fake-codex.mjs', import.meta.url));
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
type Item = { type: string; text?: string; path?: string };
type Logged = { argv?: string[]; envKeys?: string[]; codexHome?: string; pid?: number; stdin?: string };
type Rpc = { id?: string | number; method?: string; params?: { input?: { text: string }[]; threadId?: string; model?: string; effort?: string; [key: string]: unknown }; result?: unknown; error?: unknown };
function fixture(scenario = 'normal', extra: Partial<CliBrainOptions> = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-codex-')), db = new Database(':memory:');
  db.exec('CREATE TABLE turns (id TEXT PRIMARY KEY)');
  db.exec(readFileSync(new URL('../migrations/0021_brain.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('../migrations/0030_brain_stable.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('../migrations/0041_brain_session_view.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('../migrations/0071_brain_session_blocks.sql', import.meta.url), 'utf8'));
  const options = { dataDir, db, env: { PATH: process.env.PATH, HOME: dataDir, DEEPSEEK_API_KEY: 'fake', OPENAI_API_KEY: 'fake' },
    bin: [process.execPath, fake, `--scenario=${scenario}`], ...extra };
  const brain = new CodexBrain(options), store = new SessionStore(db, 'codex'), events: BrainEvent[] = [];
  const executed = vi.fn(async (_id: string, args: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(args) }], details: {} }));
  const tool: YuanTool = { name: 'echo', label: '回声', description: '回声', parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] }, execute: executed };
  const input = (overrides: Partial<BrainTurnInput> = {}): BrainTurnInput => ({ channel: 'web', turnId: 'yuan-1', model: 'fake-model', effort: 'low',
    prompt: { stable: '', memory: '', summary: '', turn: '本轮系统', system: '本轮系统' }, history: [], pending: [{ id: 'u1', role: 'user', text: '第一问', at: 1, seq: 1 }], tools: [tool], blockTool: () => undefined,
    onEvent: (e) => events.push(e), ...overrides });
  const log = (channel = 'web'): Logged[] => readFileSync(join(dataDir, 'brain', 'codex', channel, 'fake-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Logged);
  const rpc = (channel = 'web'): Rpc[] => log(channel).flatMap((l) => l.stdin ? [JSON.parse(l.stdin) as Rpc] : []);
  const reopen = () => { const b = new CodexBrain(options); cleanups.push(() => b.close()); return b; };
  cleanups.push(async () => { await brain.close(); db.close(); });
  return { dataDir, brain, store, events, input, log, rpc, executed, reopen };
}
function contract(events: BrainEvent[], result: BrainTurnResult) {
  expect(events.filter((e) => e.type === 'text').map((e) => e.delta).join('')).toBe(result.text);
  let open = false;
  for (const e of events) {
    if (e.type === 'message_start') { expect(open).toBe(false); expect(e.role).toBe('assistant'); open = true; }
    if (e.type === 'text') expect(open).toBe(true);
    if (e.type === 'message_end' && !e.steerId) { expect(open).toBe(true); open = false; }
  }
  expect(open).toBe(false);
}
const second = (f: ReturnType<typeof fixture>): BrainTurnInput => f.input({ turnId: 'yuan-2', model: 'changed-model', history: [
  { id: 'u1', role: 'user', text: '第一问', at: 1, seq: 1, turnId: 'yuan-1' }, { id: 'a1', role: 'assistant', text: '你好', turnId: 'yuan-1', at: 2, seq: 2 },
], pending: [{ id: 'u2', role: 'user', text: '第二问', at: 3, seq: 3 }] });

describe('CodexBrain', () => {
  it('流式消息、末条文字、usage 和隔离边界', async () => {
    const f = fixture('multi'), result = await f.brain.startTurn(f.input()).done;
    expect(result).toMatchObject({ status: 'finished', text: '你好最后一句', lastText: '最后一句', errorStatus: null, retry: false, usage: { input: 12, output: 3, totalTokens: 15 } });
    contract(f.events, result); expect(f.events.some((e) => e.type === 'activity')).toBe(true);
    const boot = f.log()[0]; expect(boot?.argv).toEqual([`--scenario=multi`, 'app-server']);
    expect(boot?.envKeys).toContain('CODEX_HOME'); expect(boot?.codexHome).toBe(join(f.dataDir, 'brain', 'codex-home'));
    expect(boot?.envKeys).not.toContain('DEEPSEEK_API_KEY'); expect(boot?.envKeys).not.toContain('OPENAI_API_KEY');
    const config = readFileSync(join(f.dataDir, 'brain', 'codex-home', 'config.toml'), 'utf8');
    for (const feature of ['shell_tool', 'unified_exec', 'memories', 'computer_use', 'browser_use', 'in_app_browser', 'apps', 'image_generation', 'skill_search', 'tool_suggest', 'sleep_tool', 'goals', 'hooks', 'request_permissions_tool']) expect(config).toContain(`${feature} = false`);
    expect(config).toContain('project_doc_max_bytes = 0'); expect(config).toContain('web_search = "disabled"');
    // 技能清单由元自己给，Codex 自带的那段说明关掉；这个键要写在 [features] 之前，否则会被当成 features 下的键。
    expect(config).toContain('skills.include_instructions = false'); expect(config.indexOf('skills.include_instructions')).toBeLessThan(config.indexOf('[features]'));
    expect(config).not.toContain('include_skills_usage_instructions'); expect(config).not.toContain('include_plugin_usage_instructions');
    expect(config).not.toContain('mcp_servers'); expect(config).not.toContain('code_mode_host');
    expect(f.rpc().find((m) => m.method === 'initialize')?.params).toMatchObject({ capabilities: { experimentalApi: true }, clientInfo: { name: 'yuan' } });
    expect(f.rpc().some((m) => m.method === 'initialized')).toBe(true);
    const start = f.rpc().find((m) => m.method === 'thread/start');
    expect(start?.params).toMatchObject({ sandbox: 'read-only', approvalPolicy: 'on-request', cwd: join(f.dataDir, 'brain', 'codex', 'web'), dynamicTools: [{ name: 'echo' }] });
    expect(start?.params?.dynamicTools).toHaveLength(1); expect(f.store.get('web')).toMatchObject({ seen_id: 'u1', seen_turn: 'yuan-1' });
  });
  it.each([false, true])('元工具结果回传，blockTool 拒绝=%s', async (blocked) => {
    const f = fixture('tool'), result = await f.brain.startTurn(f.input({ blockTool: () => blocked ? '只准查' : undefined })).done;
    expect(result.status).toBe('finished'); contract(f.events, result);
    expect(f.events.filter((e) => e.type.startsWith('tool_'))).toMatchObject([
      { type: 'tool_start', id: 'call-1', name: 'echo', args: { value: '工具参数' } }, { type: 'tool_end', name: 'echo', isError: blocked },
    ]);
    expect(f.executed).toHaveBeenCalledTimes(blocked ? 0 : 1);
    expect(f.rpc().find((m) => m.id === 'tool')?.result).toMatchObject({ success: !blocked, contentItems: [{ type: 'inputText', text: expect.stringContaining(blocked ? '只准查' : '工具参数') }] });
  });
  it.each(['ratelimit', 'usage-limit', 'auth', 'init-auth', 'thread-auth', 'preinit-crash', 'failed'])('失败分类 %s', async (scenario) => {
    const f = fixture(scenario), result = await f.brain.startTurn(f.input()).done;
    const failure = scenario.includes('auth') ? 'auth' : scenario === 'preinit-crash' ? 'spawn' : scenario === 'failed' ? 'other' : 'rate_limit';
    expect(result).toMatchObject({ status: 'error', failure, retry: failure === 'other', errorStatus: null }); contract(f.events, result);
  });
  it('ENOENT 归 spawn，detect 给安装命令', async () => {
    const f = fixture('normal', { bin: [join(tmpdir(), 'yuan-codex-does-not-exist')] });
    expect(await f.brain.startTurn(f.input()).done).toMatchObject({ status: 'error', failure: 'spawn', retry: false });
    expect(await f.brain.detect()).toEqual({ ok: false, reason: '未安装', command: 'npm i -g @openai/codex', missing: true });
  });
  it.each(['retry', 'no-retry-notice'])('带 willRetry 的 error 通知只报活动，等待最终结果：%s', async (scenario) => {
    const f = fixture(scenario), result = await f.brain.startTurn(f.input()).done;
    expect(result.status).toBe('finished'); expect(f.events[0]).toEqual({ type: 'activity' }); contract(f.events, result);
  });
  it.each(['stop', 'hang'])('abort %s：确认结束或 3 秒后杀进程', async (scenario) => {
    const f = fixture(scenario), turn = f.brain.startTurn(f.input());
    await vi.waitFor(() => expect(f.events.some((e) => e.type === 'text')).toBe(true));
    const pid = f.log()[0]?.pid; expect(pid).toBeGreaterThan(1);
    const begin = Date.now(); turn.abort();
    const result = await turn.done;
    expect(result.status).toBe('aborted'); expect(result.failure).toBeUndefined(); contract(f.events, result);
    if (scenario === 'hang') expect(Date.now() - begin).toBeGreaterThanOrEqual(2900);
    await vi.waitFor(() => expect(() => process.kill(pid ?? -1, 0)).toThrow());
    expect(f.rpc().find((m) => m.method === 'turn/interrupt')?.params).toMatchObject({ threadId: expect.any(String), turnId: expect.any(String) });
    expect(f.store.get('web')).toMatchObject({ seen_turn: null, pid: null });
  });
  it('初始化前立刻 abort，done 仍能结束', async () => {
    const f = fixture(), turn = f.brain.startTurn(f.input()); turn.abort();
    expect((await turn.done).status).toBe('aborted');
  });
  it('刚启动就 close 也会等该轮结束，且不留下 pid', async () => {
    const f = fixture('hang'), turn = f.brain.startTurn(f.input()); await f.brain.close();
    expect((await turn.done).status).toBe('aborted'); expect(f.store.pids()).toEqual([]);
  });
  it('多渠道进程独立，close 等待所有活轮退出', async () => {
    const f = fixture('hang'), a = f.brain.startTurn(f.input()), b = f.brain.startTurn(f.input({ channel: 'telegram' }));
    await vi.waitFor(() => expect(f.events.filter((e) => e.type === 'text')).toHaveLength(2));
    const pids = [f.log()[0]?.pid, f.log('telegram')[0]?.pid]; expect(pids[0]).not.toBe(pids[1]);
    await f.brain.close(); expect((await a.done).status).toBe('aborted'); expect((await b.done).status).toBe('aborted');
    expect(f.store.pids()).toEqual([]); for (const pid of pids) expect(() => process.kill(pid ?? -1, 0)).toThrow();
  });
  it('空闲进程崩溃后清 pid，下一轮重新起进程 resume', async () => {
    const f = fixture('idle-crash'); await f.brain.startTurn(f.input()).done;
    await vi.waitFor(() => expect(f.store.get('web')?.pid).toBeNull());
    expect((await f.brain.startTurn(second(f)).done).status).toBe('finished');
    expect(f.rpc().filter((m) => m.method === 'thread/resume')).toHaveLength(1);
  });
  it('构造时调用公共孤儿回收，再清 pid', async () => {
    const f = fixture(); await f.brain.startTurn(f.input()).done;
    const pid = f.store.get('web')?.pid, reap = vi.spyOn(proc, 'reapStale').mockImplementation(() => {});
    try { f.reopen(); expect(reap).toHaveBeenCalledWith(pid, basename(process.execPath)); expect(f.store.get('web')?.pid).toBeNull(); }
    finally { reap.mockRestore(); }
  });
  it('中途崩溃保留账本，下一轮起进程 resume', async () => {
    const f = fixture('crash-once'), result = await f.brain.startTurn(f.input()).done;
    expect(result).toMatchObject({ status: 'error', failure: 'other', retry: true, text: '半句' }); contract(f.events, result);
    expect(f.store.get('web')).toMatchObject({ session_id: expect.any(String), pid: null, seen_turn: null });
    const next = await f.brain.startTurn(second(f)).done;
    expect(next.status).toBe('finished'); expect(f.rpc().filter((m) => m.method === 'thread/resume')).toHaveLength(1);
    expect(f.log().filter((l) => l.argv)).toHaveLength(2);
  });
  it('第二轮只补增量，带本轮背景并可换模型', async () => {
    const f = fixture(); await f.brain.startTurn(f.input()).done; await f.brain.startTurn(second(f)).done;
    const starts = f.rpc().filter((m) => m.method === 'turn/start'), text = starts[1]?.params?.input?.[0]?.text;
    expect(text).toBe(turnMessage(second(f), { session_id: '', seen_id: 'u1', seen_turn: 'yuan-1', injected: 10, pid: null, stable: stableHash(''), memory_hash: stableHash(''), input_tokens: null, seen_seq: 1 }).text);
    expect(text).toContain('<元·本轮背景>'); expect(text).toContain('第二问'); expect(text).not.toContain('第一问'); expect(text).not.toContain('你好');
    expect(starts[1]?.params).toMatchObject({ model: 'changed-model', effort: 'low' });
    expect(f.log().filter((l) => l.argv)).toHaveLength(1);
    expect(f.store.get('web')?.injected).toBe(starts.reduce((n, m) => n + (m.params?.input?.[0]?.text.length ?? 0), 0));
  });
  it.each(['compact-item', 'compact-legacy'])('Codex 自己压缩了线程（%s）：这一轮答完，序号记空，下一轮开新线程、整段重喂', async (scenario) => {
    const f = fixture(scenario), result = await f.brain.startTurn(f.input({ prompt: { stable: '', memory: '长期记忆原文', summary: '', turn: '本轮系统', system: '本轮系统' } })).done;
    expect(result).toMatchObject({ status: 'finished', text: '你好' }); contract(f.events, result);
    expect(f.store.get('web')?.seen_seq).toBeNull();
    expect((await f.brain.startTurn(second(f)).done).status).toBe('finished');
    const methods = f.rpc().filter((m) => m.method?.startsWith('thread/')).map((m) => m.method);
    expect(methods).toEqual(['thread/start', 'thread/start']);
    const text = f.rpc().filter((m) => m.method === 'turn/start')[1]?.params?.input?.[0]?.text;
    for (const s of ['第一问', '你好', '第二问']) expect(text).toContain(s);
  });
  it('CLI 关闭后从数据库 resume，pid 清空', async () => {
    const f = fixture(); await f.brain.startTurn(f.input()).done; await f.brain.close();
    expect(f.store.get('web')?.pid).toBeNull();
    expect((await f.reopen().startTurn(second(f)).done).status).toBe('finished');
    expect(f.rpc().filter((m) => m.method === 'thread/resume')).toHaveLength(1);
  });
  it('resume-missing 只 fresh 重试一次，恢复全量上下文', async () => {
    const f = fixture('resume-missing'); await f.brain.startTurn(f.input()).done; await f.brain.close();
    expect((await f.reopen().startTurn(second(f)).done).status).toBe('finished');
    const methods = f.rpc().filter((m) => m.method?.startsWith('thread/')).map((m) => m.method);
    expect(methods).toEqual(['thread/start', 'thread/resume', 'thread/start']);
    expect(f.rpc().filter((m) => m.method === 'turn/start')[1]?.params?.input?.[0]?.text).toContain('第一问');
    expect(f.store.get('web')?.seen_turn).toBe('yuan-2');
  });
  it('普通 resume 失败保留旧行，不重开', async () => {
    const f = fixture('resume-other'); await f.brain.startTurn(f.input()).done; await f.brain.close();
    expect(await f.reopen().startTurn(second(f)).done).toMatchObject({ status: 'error', failure: 'other', retry: true });
    expect(f.rpc().filter((m) => m.method === 'thread/start')).toHaveLength(1); expect(f.store.get('web')?.seen_turn).toBe('yuan-1');
  });
  it.each([false, true])('插话只在 CLI 接受后确认，拒绝=%s', async (reject) => {
    const f = fixture(reject ? 'steer-reject' : 'steer'), turn = f.brain.startTurn(f.input());
    await vi.waitFor(() => expect(f.events.some((e) => e.type === 'text')).toBe(true));
    turn.steer('u-steer', '补充', 4);
    if (reject) { await vi.waitFor(() => expect(f.rpc().some((m) => m.method === 'turn/steer')).toBe(true)); turn.abort(); }
    const result = await turn.done; contract(f.events, result);
    expect(f.events.some((e) => e.type === 'message_end' && e.steerId === 'u-steer')).toBe(!reject);
    expect(f.store.get('web')?.seen_id).toBe(reject ? 'u1' : 'u-steer');
    const initial = f.rpc().find((m) => m.method === 'turn/start')?.params?.input?.[0]?.text.length ?? 0;
    expect(f.store.get('web')?.injected).toBe(initial + (reject ? 0 : 2));
    expect(f.rpc().find((m) => m.method === 'turn/steer')?.params).toMatchObject({ expectedTurnId: expect.any(String), input: [{ type: 'text', text: '补充' }] });
  });
  it('插话回包与 turn/completed 同批到达仍记入账本', async () => {
    const f = fixture('steer-batch'), turn = f.brain.startTurn(f.input());
    await vi.waitFor(() => expect(f.events.some((e) => e.type === 'text')).toBe(true)); turn.steer('batch-id', '同批插话', 4);
    const result = await turn.done; expect(result.status).toBe('finished'); contract(f.events, result);
    expect(f.events.some((e) => e.type === 'message_end' && e.steerId === 'batch-id')).toBe(true);
    expect(f.store.get('web')?.seen_id).toBe('batch-id');
  });
  it.each([undefined, false, true])('各种审批按 schema 回包，allow=%s', async (allow) => {
    const approve = vi.fn<Approver>(async () => ({ allow: allow ?? false, reason: '元没批' }));
    const askAll = () => ({ preset: 'custom' as const, allow_tmp_delete: true, rules: { read_cmd: 'ask' as const, write_cmd: 'ask' as const, delete: 'ask' as const, push: 'ask' as const, merge: 'ask' as const, publish: 'ask' as const, deploy: 'ask' as const, external_send: 'ask' as const, privilege: 'ask' as const, credentials: 'deny' as const } });
    const f = fixture('approval', { policy: askAll, ...(allow === undefined ? {} : { approve }) });
    expect((await f.brain.startTurn(f.input()).done).status).toBe('finished');
    for (const id of ['command', 'file']) expect(f.rpc().find((m) => m.id === id)?.result).toEqual({ decision: allow ? 'accept' : 'decline' });
    expect(f.rpc().find((m) => m.id === 'permissions')?.result).toEqual({ permissions: allow ? { network: { enabled: true } } : {}, scope: 'turn' });
    for (const id of ['legacy', 'patch']) expect(f.rpc().find((m) => m.id === id)?.result).toEqual({ decision: allow ? 'approved' : { denied: { rejection: '元没批' } } });
    expect(f.rpc().find((m) => m.id === 'unknown')?.error).toMatchObject({ code: -32601 });
    if (allow !== undefined) {
      expect(approve).toHaveBeenCalledTimes(5);
      expect(approve.mock.calls[0]?.[0]).toMatchObject({ brain: 'codex', channel: 'web', turnId: 'yuan-1', detail: expect.any(String) });
      expect(approve.mock.calls[0]?.[0].detail.length).toBe(605);
      expect(approve.mock.calls[1]?.[0]).toMatchObject({ detail: 'a.txt, b.txt' });
    }
  });
  it('模型列表走独立短进程并缓存', async () => {
    const f = fixture(), first = await f.brain.listModels();
    expect(first).toEqual([{ id: 'fake-model', label: '假模型', efforts: ['low', 'high'], defaultEffort: 'low' }]);
    expect(await f.brain.listModels()).toBe(first); expect(f.log('models').filter((l) => l.argv)).toHaveLength(1);
    const pid = f.log('models')[0]?.pid; expect(() => process.kill(pid ?? -1, 0)).toThrow();
  });
  it.each(['normal', 'auth'])('detect/health 只跑官方 login status：%s', async (scenario) => {
    const f = fixture(scenario), result = await f.brain.detect();
    expect(result.ok).toBe(scenario === 'normal'); expect(await f.brain.health()).toEqual(result);
    if (!result.ok) expect(result).toEqual({ ok: false, reason: '未登录', login: true });
    const logs = readFileSync(join(f.dataDir, 'brain', 'codex-home', 'fake-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Logged);
    expect(logs).toHaveLength(2); expect(logs[0]?.argv).toEqual([`--scenario=${scenario}`, 'login', 'status']); expect(logs[0]?.envKeys).not.toContain('OPENAI_API_KEY');
  });
  it('一键登录：官方 app-server 在元自己的目录里给授权页，登完 detect 变可用、进程收掉', async () => {
    const f = fixture('auth');
    const first = await f.brain.login(), again = await f.brain.login();
    expect(first.url).toBe('about:blank#fake-codex-login'); expect(again.done).toBe(first.done);
    expect(await first.done).toBe(true);
    expect(await f.brain.detect()).toEqual({ ok: true });
    const boot = f.log('login')[0]; expect(boot?.argv).toEqual(['--scenario=auth', 'app-server']); expect(boot?.codexHome).toBe(join(f.dataDir, 'brain', 'codex-home'));
    expect(boot?.envKeys).not.toContain('OPENAI_API_KEY');
    expect(f.rpc('login').find((m) => m.method === 'account/login/start')?.params).toEqual({ type: 'chatgpt' });
    await vi.waitFor(() => expect(() => process.kill(boot?.pid ?? -1, 0)).toThrow());
    expect((await f.brain.login()).url).toBe(first.url);
  });
});

describe('CodexBrain 量具', () => {
  it('一轮三次请求（第二次重报一遍不算）：requests = 3，peak = 最大那次的输入（含缓存）', async () => {
    const f = fixture('requests'), result = await f.brain.startTurn(f.input()).done;
    expect(result).toMatchObject({ status: 'finished', requests: 3, peakInput: 300, usage: { input: 300, cacheRead: 300 } });
  });
});

describe('CodexBrain 前台提速', () => {
  const prompt = (stable: string) => ({ stable, memory: '', summary: '', turn: '记忆块\n\n现场', system: `${stable}\n\n记忆块\n\n现场` });
  it('不变段放进开线程的 baseInstructions，每轮消息只带记忆块和现场；人设改了开新线程', async () => {
    const f = fixture(); await f.brain.startTurn(f.input({ prompt: prompt('我是元·人设原文') })).done;
    await f.brain.startTurn({ ...second(f), model: 'fake-model', prompt: prompt('我是元·人设原文') }).done;
    expect(f.rpc().find((m) => m.method === 'thread/start')?.params?.baseInstructions).toBe(`${CLI_SYSTEM_PROMPT}\n\n我是元·人设原文`);
    const texts = f.rpc().filter((m) => m.method === 'turn/start').map((m) => m.params?.input?.[0]?.text ?? '');
    expect(texts).toHaveLength(2); for (const t of texts) { expect(t).not.toContain('人设原文'); expect(t).toContain('现场'); }
    expect(f.rpc().filter((m) => m.method === 'thread/start')).toHaveLength(1);
    const two = second(f), third = (stable: string) => f.input({ turnId: 'yuan-3', prompt: prompt(stable), pending: [{ id: 'u3', role: 'user', text: '第三问', at: 5, seq: 5 }],
      history: [...two.history, ...two.pending, { id: 'a2', role: 'assistant', text: '好', turnId: 'yuan-2', at: 4, seq: 4 }] });
    // 同一份人设：第三轮还在原线程上。
    const same = third('我是元·人设原文');
    expect(turnMessage({ ...same, prompt: { ...same.prompt, stable: '我是元·人设原文\necho' } }, f.store.get('web')).fresh).toBe(false);
    await f.brain.startTurn(third('我是元·改过的人设')).done;
    const starts = f.rpc().filter((m) => m.method === 'thread/start');
    expect(f.log().filter((l) => l.argv)).toHaveLength(2); expect(starts).toHaveLength(2);
    expect(starts[1]?.params?.baseInstructions).toBe(`${CLI_SYSTEM_PROMPT}\n\n我是元·改过的人设`);
    expect(f.store.get('web')?.stable).toBe(stableHash('我是元·改过的人设\necho'));
  });
  it('工具名单变了开新线程，把新名单带上；名单没变接着原线程', async () => {
    const f = fixture(); await f.brain.startTurn(f.input()).done;
    const jot: YuanTool = { name: 'jot', label: '记', description: '记', parameters: { type: 'object', properties: {} }, execute: async () => ({ content: [], details: {} }) };
    const echo = f.input().tools[0] as YuanTool, tools = [echo, jot], two = second(f);
    await f.brain.startTurn({ ...two, tools }).done;
    const starts = () => f.rpc().filter((m) => m.method === 'thread/start');
    expect(starts()).toHaveLength(2);
    expect((starts()[1]?.params?.dynamicTools as { name: string }[]).map((t) => t.name)).toEqual(['echo', 'jot']);
    expect(f.rpc().filter((m) => m.method === 'turn/start')[1]?.params?.input?.[0]?.text).toContain('第一问');
    await f.brain.startTurn(f.input({ turnId: 'yuan-3', tools, pending: [{ id: 'u3', role: 'user', text: '第三问', at: 5, seq: 5 }],
      history: [...two.history, ...two.pending, { id: 'a2', role: 'assistant', text: '好', turnId: 'yuan-2', at: 4, seq: 4 }] })).done;
    expect(starts()).toHaveLength(2);
  });
  it('预热只做 initialize，不开线程不发话；下一轮复用这个进程', async () => {
    const f = fixture();
    await f.brain.warm({ channel: 'web', model: 'fake-model', effort: 'low', stable: '人设', tools: [] });
    await vi.waitFor(() => expect(f.rpc().map((m) => m.method).filter(Boolean)).toEqual(['initialize', 'initialized']));
    expect(f.store.get('web')).toBeUndefined();
    expect((await f.brain.startTurn(f.input({ prompt: prompt('人设') })).done).status).toBe('finished');
    expect(f.log().filter((l) => l.argv)).toHaveLength(1);
    expect(f.rpc().filter((m) => m.method === 'initialize')).toHaveLength(1);
    expect(f.rpc().filter((m) => m.method === 'thread/start')).toHaveLength(1);
  });
});

// 几十字节的真 PNG：1×1 像素。
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const pngFile = (dir: string) => { const path = join(dir, 'cat.png'); writeFileSync(path, Buffer.from(PNG, 'base64')); return path; };

describe('CodexBrain 看图', () => {
  const withImage = (f: ReturnType<typeof fixture>) => f.input({ pending: [{ id: 'u1', role: 'user', text: '看看这张', at: 1, seq: 1, images: [{ path: pngFile(f.dataDir), mime: 'image/png' }] }] });
  const startInput = (f: ReturnType<typeof fixture>) => (f.rpc().find((m) => m.method === 'turn/start')?.params?.input ?? []) as Item[];
  it('turn/start 的 input 在文字后面跟 localImage 本地路径', async () => {
    const f = fixture(); const input = withImage(f);
    expect((await f.brain.startTurn(input).done).status).toBe('finished');
    const items = startInput(f);
    expect(items.map((i) => i.type)).toEqual(['text', 'localImage']);
    expect(items[1]?.path).toBe(input.pending[0]?.images?.[0]?.path);
    expect(items[0]?.text).not.toContain(blindNote(1));
  });
  it('模型列表说当前模型不收图：不给 localImage，正文后面补提示', async () => {
    const f = fixture('blind');
    expect((await f.brain.startTurn(withImage(f)).done).status).toBe('finished');
    const items = startInput(f);
    expect(items.map((i) => i.type)).toEqual(['text']);
    expect(items[0]?.text?.endsWith(`看看这张\n\n${blindNote(1)}`)).toBe(true);
  });
});

describe('CodexBrain once（整理记忆等一次性问答）', () => {
  const ask = { system: '系统规格', prompt: '这是正文', model: 'fake-model', effort: 'high', timeoutMs: 10_000 };
  it('正常回复：文字和用量对得上（缓存从输入里拆出来），模型、档位、系统提示加正文都到了 CLI', async () => {
    const f = fixture();
    const r = await f.brain.once(ask);
    expect(r?.text).toBe('整理好了');
    expect(r?.usage).toMatchObject({ input: 6, cacheRead: 4, output: 3, totalTokens: 13 });
    const seen = f.log('background');
    expect(seen.find((l) => l.argv?.includes('exec'))?.argv).toEqual(expect.arrayContaining(['-m', 'fake-model', '-c', 'model_reasoning_effort=high']));
    expect(seen.find((l) => 'once' in l)).toMatchObject({ once: { stdin: '系统规格\n\n这是正文' } });
  });
  it('CLI 报失败、没给最终回复：给 null', async () => {
    const f = fixture('once-fail');
    expect(await f.brain.once(ask)).toBeNull();
  });
  it('旧会话里平铺的外接工具名照样认回原工具', async () => {
    const f = fixture('tool-ext-flat'), ext = vi.fn(async () => ({ content: [{ type: 'text' as const, text: '查到了' }], details: {} }));
    const external: YuanTool = { ...(f.input().tools[0] as YuanTool), name: 'mcp__notes__a.b', execute: ext };
    expect((await f.brain.startTurn(f.input({ tools: [external] })).done).status).toBe('finished');
    expect(ext).toHaveBeenCalledTimes(1);
    expect(f.rpc().find((m) => m.id === 'tool')?.result).toMatchObject({ success: true, contentItems: [{ type: 'inputText', text: '查到了' }] });
  });
  it('浏览器、Chrome、电脑操控的工具平铺常驻，不挂命名空间、不延后', async () => {
    const f = fixture(), own = f.input().tools[0] as YuanTool;
    await f.brain.startTurn(f.input({ tools: ['mcp__browser__open', 'mcp__chrome__click', 'mcp__computer__screenshot'].map((name) => ({ ...own, name })) })).done;
    const sent = f.rpc().find((m) => m.method === 'thread/start')?.params?.dynamicTools as { type: string; name: string; deferLoading?: boolean }[];
    expect(sent.map((t) => [t.type, t.name, t.deferLoading])).toEqual([
      ['function', 'ext__browser__open', undefined], ['function', 'ext__chrome__click', undefined], ['function', 'ext__computer__screenshot', undefined]]);
  });
  it('元自己少用的工具归到 yuan 命名空间、延后加载，调回来执行的还是原来那件', async () => {
    const f = fixture('tool-own'), rare = vi.fn(async (_id: string, args: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(args) }], details: {} }));
    const own = f.input().tools[0] as YuanTool;
    const result = await f.brain.startTurn(f.input({ tools: [own, { ...own, name: 'read_memory', execute: rare }] })).done;
    expect(result.status).toBe('finished');
    const start = f.rpc().find((m) => m.method === 'thread/start')?.params;
    expect(start?.dynamicTools).toMatchObject([{ type: 'function', name: 'echo' }, { type: 'namespace', name: 'yuan', tools: [{ type: 'function', name: 'read_memory', deferLoading: true }] }]);
    expect(start?.baseInstructions).toContain('- yuan：read_memory');
    expect(rare.mock.calls[0]?.slice(0, 2)).toEqual(['call-1', { value: '工具参数' }]);
    expect(f.rpc().find((m) => m.id === 'tool')?.result).toMatchObject({ success: true });
    expect(f.executed).not.toHaveBeenCalled();
  });
  it('外接工具按服务挂到 ext__ 命名空间、延后加载发给 Codex，调用回来认回原名、参数原样', async () => {
    const f = fixture('tool-ext'), ext = vi.fn(async (_id: string, args: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(args) }], details: {} }));
    const own = f.input().tools[0] as YuanTool;
    const external: YuanTool = { name: 'mcp__notes__a.b', label: '笔记', description: '外接', parameters: own.parameters, execute: ext };
    const result = await f.brain.startTurn(f.input({ tools: [own, external] })).done;
    expect(result.status).toBe('finished');
    expect(f.rpc().find((m) => m.method === 'thread/start')?.params?.dynamicTools).toMatchObject([{ type: 'function', name: 'echo' },
      { type: 'namespace', name: 'ext__notes', tools: [{ type: 'function', name: 'a_b', deferLoading: true }] }]);
    expect(f.rpc().find((m) => m.method === 'thread/start')?.params?.baseInstructions).toContain('先用 tool_search 找到再调；没找过，别说没有这个工具。\n- ext__notes：a_b');
    expect(ext).toHaveBeenCalledTimes(1); expect(ext.mock.calls[0]?.slice(0, 2)).toEqual(['call-1', { value: '工具参数' }]);
    expect(f.executed).not.toHaveBeenCalled();
  });
});

it('独立验证候选版本、握手和目录，失败也不接管已有会话', async () => {
  const { verifyCodex } = await import('../src/agent/brain/verify-codex.ts');
  const f = fixture('stop');
  const turn = f.brain.startTurn(f.input());
  await vi.waitFor(() => expect(f.events.some(e => e.type === 'text')).toBe(true));
  const pid = f.store.get('web')?.pid;
  if (!pid) throw new Error('没有运行中的 Codex');
  const bin = [process.execPath, fake, '--scenario=models-paged'];
  expect((await verifyCodex(bin, '0.134.0', 'visible-2')).models).toContain('visible-2');
  await expect(verifyCodex(bin, '0.134.0', 'absent')).rejects.toThrow('absent');
  await expect(verifyCodex([process.execPath, fake, '--scenario=models-empty'], '0.134.0')).rejects.toThrow('未列出模型');
  await expect(verifyCodex(bin, '0.100.0')).rejects.toThrow('版本');
  await expect(verifyCodex([process.execPath, fake, '--scenario=preinit-crash'], '0.134.0')).rejects.toThrow();
  expect(f.store.get('web')?.pid).toBe(pid);
  expect(process.kill(pid, 0)).toBe(true);
  expect(f.rpc().some(m => m.method === 'turn/interrupt')).toBe(false);
  turn.abort();
  expect((await turn.done).status).toBe('aborted');
});
