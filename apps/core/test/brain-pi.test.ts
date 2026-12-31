import { mkdtempSync, readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import type { CliBrainOptions } from '../src/agent/brain/claude.ts';
import { CLI_SYSTEM_PROMPT, SessionStore } from '../src/agent/brain/cli.ts';
import { PiBrain } from '../src/agent/brain/pi.ts';
import type { BrainEvent, BrainMessage, BrainTurnInput, BrainTurnResult } from '../src/agent/brain/types.ts';
import type { YuanTool } from '../src/agent/types.ts';

// 复用 pi 已带的 TypeBox，测试不新增依赖。
const Type = createRequire(import.meta.resolve('@earendil-works/pi-ai'))('typebox') as {
  Object(properties: Record<string, unknown>): Record<string, unknown>; String(): Record<string, unknown>;
};
const required = <T>(value: T | null | undefined): T => { assert(value !== undefined && value !== null); return value; };
const fake = fileURLToPath(new URL('./fakes/fake-pi.mjs', import.meta.url));
type Log = { argv?: string[]; env?: string[]; pid?: number; stdin?: string; tool?: { isError: boolean; text: string } };
type Command = { type: string; id: string; message?: string };
const cleanups: (() => Promise<void>)[] = [];
const echo: YuanTool = { name: 'echo', label: 'echo', description: '回声', parameters: Type.Object({ text: Type.String() }),
  execute: async (_id, args) => ({ content: [{ type: 'text', text: (args as { text: string }).text }], details: {} }) };

function fixture(scenario = 'normal', overrides: Partial<CliBrainOptions> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-pi-')); const db = new Database(':memory:');
  db.exec('CREATE TABLE turns (id TEXT PRIMARY KEY)');
  for (const m of ['0021_brain.sql', '0022_brain_picks.sql', '0030_brain_stable.sql', '0041_brain_session_view.sql', '0071_brain_session_blocks.sql']) db.exec(readFileSync(new URL('../migrations/' + m, import.meta.url), 'utf8'));
  db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)');
  const options = { dataDir: dir, db, env: { PATH: process.env.PATH, HOME: dir, DEEPSEEK_API_KEY: 'fake', ANTHROPIC_API_KEY: 'fake', TELEGRAM_BOT_TOKEN: 'fake' },
    bin: [process.execPath, fake, '--scenario=' + scenario], ...overrides };
  const brain = new PiBrain(options); const events: BrainEvent[] = []; const store = new SessionStore(db, 'pi');
  cleanups.push(async () => { await brain.close(); db.close(); await rm(dir, { recursive: true, force: true, maxRetries: 20 }); }); // 不能同步删：探活的进程要等这边把它的标准输入关上才退。
  const pending: BrainMessage[] = [{ id: 'u1', role: 'user', text: '第一轮独有', at: 1, seq: 1 }];
  const input: BrainTurnInput = { channel: 'web', turnId: 't1', prompt: { stable: '', memory: '', summary: '', turn: '当前背景', system: '当前背景' }, history: [], pending,
    tools: [echo], blockTool: () => undefined, model: 'fake/fast', effort: 'low', onEvent: (e) => { events.push(e); } };
  const logs = (channel = 'web'): Log[] => readFileSync(join(dir, 'brain', 'pi', channel, 'fake-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Log);
  const commands = (type: string, channel = 'web'): Command[] => logs(channel).flatMap((l) => l.stdin ? [JSON.parse(l.stdin) as Command] : []).filter((c) => c.type === type);
  const spawns = () => logs().filter((l) => l.argv);
  return { brain, db, dir, store, input, events, logs, commands, spawns };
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
const arg = (argv: string[], flag: string) => argv[argv.indexOf(flag) + 1];
async function waitFor(predicate: () => boolean) { for (let i = 0; i < 300 && !predicate(); i++) await delay(10); expect(predicate()).toBe(true); }
const next = (f: ReturnType<typeof fixture>, id: string, turnId: string) => {
  const top = Math.max(...f.input.history.map((m) => m.seq), ...f.input.pending.map((m) => m.seq));
  f.input.history = [...f.input.history, ...f.input.pending, { id: 'a-' + turnId, role: 'assistant', text: '上一轮回复', at: 2, seq: top + 1, turnId: f.input.turnId }];
  f.input.pending = [{ id, role: 'user', text: id + '独有', at: 3, seq: top + 2 }]; f.input.turnId = turnId;
};
afterEach(async () => { for (const close of cleanups.splice(0)) await close(); });

describe('PiBrain', () => {
  it('流式事件、usage，以及参数和环境隔离', async () => {
    const f = fixture(); const r = await f.brain.startTurn(f.input).done;
    expect(r).toMatchObject({ status: 'finished', text: '你好，Banz。', lastText: '你好，Banz。', retry: false, errorStatus: null, requests: 1, peakInput: 6,
      usage: { input: 4, output: 2, cacheRead: 1, cacheWrite: 1, totalTokens: 8 } });
    assertMessages(f.events, r); expect(f.events.some((e) => e.type === 'activity')).toBe(true);
    const { argv, env } = required(f.spawns()[0]); const a = required(argv);
    expect(a).toEqual(expect.arrayContaining(['--mode', 'rpc', '-ns', '-np', '-nc', '--no-themes', '-na', '-ne', '-nbt', '--model', 'fake/fast', '--thinking', 'low']));
    expect(arg(a, '--system-prompt')).toBe(CLI_SYSTEM_PROMPT);
    expect(arg(a, '-e')).toMatch(/pi-tools\.ts$/);
    expect(arg(a, '--session-dir')).toBe(join(f.dir, 'brain', 'pi', 'web', 'sessions'));
    expect(arg(a, '--session-id')).toBe(required(f.store.get('web')).session_id);
    expect(env).toEqual(expect.arrayContaining(['YUAN_TOOLS_URL', 'YUAN_TOOLS_TOKEN', 'PI_SKIP_VERSION_CHECK']));
    for (const name of ['DEEPSEEK_API_KEY', 'ANTHROPIC_API_KEY', 'TELEGRAM_BOT_TOKEN']) expect(env).not.toContain(name);
    const prompt = required(f.commands('prompt')[0]);
    expect(f.store.get('web')).toMatchObject({ seen_id: 'u1', seen_turn: 't1', injected: required(prompt.message).length });
    expect(prompt.message).toContain('第一轮独有');
  });
  it.each([false, true])('元工具经扩展往返，blockTool=%s', async (blocked) => {
    const f = fixture('tool'); f.input.blockTool = () => blocked ? '本轮只能查' : undefined;
    const r = await f.brain.startTurn(f.input).done; assertMessages(f.events, r);
    expect(r).toMatchObject({ status: 'finished', text: '收到。', requests: 2 });
    expect(f.events.find((e) => e.type === 'tool_start')).toMatchObject({ name: 'echo', args: { text: '回声来了' } });
    expect(f.events.find((e) => e.type === 'tool_end')).toMatchObject({ name: 'echo', isError: blocked });
    expect(required(f.logs().find((l) => l.tool)).tool).toEqual({ isError: blocked, text: blocked ? expect.stringContaining('本轮只能查') : '回声来了' });
  });
  it('第二轮只补增量，复用同一进程', async () => {
    const f = fixture(); await f.brain.startTurn(f.input).done;
    next(f, 'u2', 't2'); f.input.history.push({ id: 'other', role: 'user', text: '别的渠道增量', at: 3, seq: 5 });
    await f.brain.startTurn(f.input).done;
    const prompts = f.commands('prompt'); expect(prompts).toHaveLength(2);
    const second = required(required(prompts[1]).message);
    expect(second).toContain('<元·本轮背景>'); expect(second).toContain('别的渠道增量'); expect(second).toContain('u2独有'); expect(second).not.toContain('第一轮独有');
    expect(f.spawns()).toHaveLength(1); expect(required(f.store.get('web')).seen_turn).toBe('t2');
  });
  it('插话等 pi 回包才确认，seen_id 和 injected 计入插话', async () => {
    const f = fixture('steer'); const turn = f.brain.startTurn(f.input);
    await waitFor(() => f.events.some((e) => e.type === 'text'));
    const initial = required(f.store.get('web')).injected; turn.steer('steer1', '插话', 9);
    expect(f.events.some((e) => e.type === 'message_end' && e.steerId)).toBe(false);
    const r = await turn.done; assertMessages(f.events, r);
    expect(f.events).toContainEqual({ type: 'message_end', steerId: 'steer1' }); expect(r.text).toBe('先说一半收到插话');
    expect(f.store.get('web')).toMatchObject({ seen_id: 'steer1', injected: initial + 2 }); expect(f.commands('steer')[0]).toMatchObject({ message: '插话' });
  });
  it('pi 拒收插话就不确认', async () => {
    const f = fixture('steer-reject'); const turn = f.brain.startTurn(f.input);
    await waitFor(() => f.events.some((e) => e.type === 'text')); turn.steer('steer1', '插话', 9);
    await turn.done; expect(f.events.some((e) => e.type === 'message_end' && e.steerId)).toBe(false);
    expect(required(f.store.get('web')).seen_id).toBe('u1');
  });
  it('启动前插话不发，立即打断', async () => {
    const f = fixture(); const turn = f.brain.startTurn(f.input); turn.abort(); turn.steer('early', '过早', 1);
    expect((await turn.done).status).toBe('aborted'); expect(f.events.some((e) => e.type === 'message_end' && e.steerId)).toBe(false);
  });
  it.each(['stop', 'hang'])('打断 %s：pi 确认才算停，等不到就杀进程', async (scenario) => {
    const f = fixture(scenario); const turn = f.brain.startTurn(f.input);
    await waitFor(() => f.events.some((e) => e.type === 'text')); const pid = required(required(f.store.get('web')).pid);
    const before = Date.now(); turn.abort(); const r = await turn.done;
    expect(r.status).toBe('aborted'); assertMessages(f.events, r); expect(required(f.store.get('web')).seen_turn).toBeNull();
    expect(f.commands('abort')).toHaveLength(1);
    if (scenario === 'hang') {
      expect(Date.now() - before).toBeGreaterThanOrEqual(2900);
      await waitFor(() => { try { process.kill(pid, 0); return false; } catch { return true; } });
    } else {
      expect(Date.now() - before).toBeLessThan(2000);
      // 正常停下的进程留着给下一轮用。
      expect(() => process.kill(pid, 0)).not.toThrow();
    }
  }, 10_000);
  it.each([['ratelimit', 'rate_limit'], ['nokey', 'auth'], ['preinit', 'spawn'], ['crash', 'other']])('失败分类 %s', async (scenario, failure) => {
    const f = fixture(scenario); const r = await f.brain.startTurn(f.input).done;
    expect(r).toMatchObject({ status: 'error', failure, retry: failure === 'other', errorStatus: null }); assertMessages(f.events, r);
  });
  it('自动重试成功算完成', async () => {
    const f = fixture('retry'); expect(await f.brain.startTurn(f.input).done).toMatchObject({ status: 'finished', text: '重试好了。', requests: 2 });
  });
  it('没装：开轮是 spawn，detect 给安装命令', async () => {
    const f = fixture('normal', { bin: ['/no-such-yuan-pi'] });
    expect(await f.brain.startTurn(f.input).done).toMatchObject({ status: 'error', failure: 'spawn', retry: false });
    expect(await f.brain.detect()).toEqual({ ok: false, reason: '未安装', command: 'npm install -g --ignore-scripts @earendil-works/pi-coding-agent', missing: true });
  });
  it('detect 和列模型只问 get_available_models，不带会话不发 prompt', async () => {
    const f = fixture(); expect(await f.brain.detect()).toEqual({ ok: true }); expect(await f.brain.health()).toEqual({ ok: true });
    expect(await f.brain.listModels()).toEqual([{ id: 'fake/fast', label: 'Fast', efforts: [] },
      { id: 'fake/deep', label: 'Deep', efforts: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'] }]);
    await f.brain.listModels();
    const probes = f.logs('_models').filter((l) => l.argv); expect(probes).toHaveLength(3);
    expect(required(probes[0]).argv).toEqual(expect.arrayContaining(['--no-session', '--offline', '-ne', '-nt']));
    expect(f.commands('prompt', '_models')).toHaveLength(0);
    expect(await fixture('nomodels').brain.detect()).toEqual({ ok: false, reason: '未配置模型', command: 'pi' });
  });
  it('进程死了下一轮按原 id 接上会话，只补增量', async () => {
    const f = fixture(); await f.brain.startTurn(f.input).done;
    const { session_id: session, pid } = required(f.store.get('web')); process.kill(required(pid), 'SIGKILL');
    await waitFor(() => required(f.store.get('web')).pid === null);
    next(f, 'u2', 't2'); const r = await f.brain.startTurn(f.input).done; expect(r.status).toBe('finished');
    expect(f.spawns()).toHaveLength(2); expect(arg(required(required(f.spawns()[1]).argv), '--session-id')).toBe(session);
    const second = required(required(f.commands('prompt')[1]).message);
    expect(second).toContain('u2独有'); expect(second).not.toContain('第一轮独有');
    expect(required(f.store.get('web')).session_id).toBe(session);
  });
  it('会话文件没了就整段历史重喂', async () => {
    const f = fixture(); await f.brain.startTurn(f.input).done;
    const { pid } = required(f.store.get('web')); process.kill(required(pid), 'SIGKILL');
    await waitFor(() => required(f.store.get('web')).pid === null);
    await rm(join(f.dir, 'brain', 'pi', 'web', 'sessions'), { recursive: true, force: true });
    next(f, 'u2', 't2'); expect((await f.brain.startTurn(f.input).done).status).toBe('finished');
    const second = required(required(f.commands('prompt')[1]).message);
    expect(second).toContain('第一轮独有'); expect(second).toContain('u2独有');
    expect(f.store.get('web')).toMatchObject({ seen_id: 'u2', seen_turn: 't2', injected: second.length });
  });
  it('连接器接上，工具名变了：换进程重拉清单，接回原会话；只改描述不换', async () => {
    const f = fixture(); await f.brain.startTurn(f.input).done;
    const session = f.store.get('web')?.session_id;
    next(f, 'u2', 't2'); f.input.tools = [{ ...echo, description: '回声·工人手上 3 件' }]; await f.brain.startTurn(f.input).done;
    expect(f.spawns()).toHaveLength(1);
    next(f, 'u3', 't3'); f.input.tools = [echo, { ...echo, name: 'mcp__amap__route' }]; await f.brain.startTurn(f.input).done;
    expect(f.spawns()).toHaveLength(2);
    expect(f.store.get('web')?.session_id).toBe(session);
    expect(f.commands('prompt').at(-1)?.message).not.toContain('第一轮独有');
  });
  it('换模型档位起新进程接原会话；预热的进程给下一轮直接用', async () => {
    const f = fixture(); await f.brain.startTurn(f.input).done; const session = required(f.store.get('web')).session_id;
    next(f, 'u2', 't2'); f.input.model = 'fake/deep'; f.input.effort = 'high'; await f.brain.startTurn(f.input).done;
    expect(required(f.spawns()[1]).argv).toEqual(expect.arrayContaining(['--session-id', session, '--model', 'fake/deep', '--thinking', 'high']));
    await f.brain.close();
    const g = fixture(); await g.brain.warm({ channel: 'web', model: 'fake/fast', effort: 'low', stable: '', tools: [echo] });
    expect(g.spawns()).toHaveLength(1); expect(g.commands('prompt')).toHaveLength(0);
    await g.brain.startTurn(g.input).done; expect(g.spawns()).toHaveLength(1); expect(g.commands('prompt')).toHaveLength(1);
  });
  it('close 结束正在跑的轮并清掉 pid', async () => {
    const f = fixture('hang'); const turn = f.brain.startTurn(f.input);
    await waitFor(() => f.events.some((e) => e.type === 'text')); const pid = required(required(f.store.get('web')).pid);
    await f.brain.close(); expect((await turn.done).status).toBe('aborted');
    expect(required(f.store.get('web')).pid).toBeNull();
    await waitFor(() => { try { process.kill(pid, 0); return false; } catch { return true; } });
  }, 10_000);
});
