import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createRequire } from 'node:module';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import type { BrainResponse, BrainView } from '@yuan/shared';
import { AcpBrain } from '../src/agent/brain/acp.ts';
import { agentDirs, agentOf, findIn, scanAgents } from '../src/agent/brain/catalog.ts';
import { linkModeOf, type AgentShelf } from '../src/agent/brain/chain.ts';
import { DualBrain } from '../src/agent/brain/dual.ts';
import { BrainPermits } from '../src/agent/brain/permits.ts';
import type { BrainEvent, BrainProvider } from '../src/agent/brain/types.ts';
import type { YuanTool } from '../src/agent/types.ts';
import { mountBrain } from '../src/http/brain.ts';
import { agentRegistry } from '../src/agent/brain/registry.ts';
import { workerPick } from '../src/workers/status.ts';
import { yuanFixture } from './agent-helpers.ts';
import { fakeCommand, fakeKeychain, testLive } from './helpers.ts';
import { ScriptedBrain } from './fakes/scripted-brain.ts';
import { platform } from '../src/platform/index.ts';
import { SLOW } from './slow.ts';

// 本机 agent：扫到哪些、看板点一下连上、断开、两条路的选哪条。
vi.setConfig({ testTimeout: 30000 * SLOW });
const fakeAcp = fileURLToPath(new URL('./fakes/fake-acp-brain.mjs', import.meta.url));
const Type = createRequire(import.meta.resolve('@earendil-works/pi-ai'))('typebox') as {
  Object(properties: Record<string, unknown>): Record<string, unknown>; String(): Record<string, unknown>;
};
const echo: YuanTool = { name: 'echo', label: 'echo', description: '回声', parameters: Type.Object({ text: Type.String() }),
  execute: async (_id, args) => ({ content: [{ type: 'text', text: (args as { text: string }).text }], details: {} }) };
type Log = { pid: number; method: string; params?: Record<string, unknown>; list?: { tools: { name: string }[] }; call?: { content: { text: string }[]; isError: boolean } };

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function waitFor(predicate: () => boolean) { for (let i = 0; i < 300 && !predicate(); i++) await delay(10); expect(predicate()).toBe(true); }

type Fixture = ReturnType<typeof yuanFixture>;
/** 一个临时 bin 目录当「本机」；make 决定每家造成什么样（真进程的假 agent，或不起进程的替身）。夹具要等元建好才有，所以给个取值函数。 */
function setup(make: (id: string, f: () => Fixture) => BrainProvider | undefined, installed: string[] = ['hermes']) {
  const bin = mkdtempSync(join(tmpdir(), 'yuan-bin-'));
  for (const name of installed) fakeCommand(bin, name);
  let found = scanAgents([bin]);
  const shelf: AgentShelf = { installed: () => [...found.keys()], rescan: () => { found = scanAgents([bin]); }, make: (id) => make(id, () => f),
    path: (id) => found.get(id), find: (c) => findIn([bin], c) };
  const f = yuanFixture({ agents: shelf });
  const mount = (y = f.yuan) => {
    const app = new Hono();
    mountBrain(app, { chain: y.chain, models: y.models, permits: new BrainPermits(f.ledger, { onChange: () => {} }), ledger: f.ledger, live: testLive(f.config), security: { env: {}, runSecurity: fakeKeychain().runSecurity }, registry: agentRegistry(async () => ({ agents: [] })), changed: () => {} });
    return async (path: string, method = 'GET', body?: unknown) => {
      const res = await app.request(path, { method, ...(body !== undefined && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
      return { status: res.status, json: await res.json() as BrainResponse & { error?: string } };
    };
  };
  const view = (r: BrainResponse, id: string) => r.brains.find((b) => b.id === id) as BrainView;
  return { f, bin, shelf, call: mount(), mount, view };
}
/** 真起进程的假 ACP agent，按 hermes 那行的形状造。 */
function fakeHermes(f: Fixture, mode = '') {
  const log = join(f.dataDir, `hermes-${mode || 'ok'}.jsonl`);
  const brain = new AcpBrain({ dataDir: f.dataDir, db: f.ledger.db, env: { PATH: process.env.PATH, HOME: f.dataDir },
    kind: { id: 'hermes', command: process.execPath, args: [fakeAcp, `--log=${log}`, `--mode=${mode}`], login: 'hermes model' } });
  const logs = (): Log[] => readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Log);
  return { brain, logs };
}

describe('扫描', () => {
  it('只认表里的命令，要是能执行的文件；同名取先找到的那个目录', () => {
    const a = mkdtempSync(join(tmpdir(), 'yuan-bin-')); const b = mkdtempSync(join(tmpdir(), 'yuan-bin-'));
    const hermes = fakeCommand(a, 'hermes'); fakeCommand(b, 'hermes'); const goose = fakeCommand(b, 'goose'); fakeCommand(a, 'not-an-agent');
    writeFileSync(join(a, 'gemini'), ''); mkdirSync(join(a, 'opencode'));
    expect(Object.fromEntries(scanAgents([a, b]))).toEqual({ hermes, goose });
  });
  it('Antigravity 的命令叫 agy：扫到的是它，按 ACP 连', () => {
    const dir = mkdtempSync(join(tmpdir(), 'yuan-bin-')); const agy = fakeCommand(dir, 'agy'); fakeCommand(dir, 'antigravity-helper');
    expect(Object.fromEntries(scanAgents([dir]))).toEqual({ antigravity: agy });
    expect(agentOf('antigravity')).toMatchObject({ label: 'Antigravity', transports: ['acp'], args: ['acp', '--process-per-session'], login: 'agy' });
  });
  it('PATH 以外再看常见的用户安装目录，不重复', () => {
    const dirs = agentDirs({ PATH: ['/usr/bin', '/opt/homebrew/bin'].join(delimiter), HOME: '/Users/x' });
    const home = (platform.info.os === 'windows'
      ? ['.local/bin', 'AppData/Roaming/npm', 'AppData/Local/pnpm', '.bun/bin', '.cargo/bin', '.openclaw/bin', 'AppData/Local/Microsoft/WinGet/Links']
      : ['.local/bin', '.npm-global/bin', '.bun/bin', '.cargo/bin', '.openclaw/bin']).map((d) => join('/Users/x', d));
    expect(dirs).toEqual(['/usr/bin', '/opt/homebrew/bin', ...home, ...(platform.info.os === 'windows' ? [] : ['/usr/local/bin'])]);
  });
});

describe('连上、断开', () => {
  it('扫到的进 found；连上排最后、显示 ACP；挪到第一就由它答；断开回 found、进程关掉、下一轮换别家', async () => {
    let hermes: ReturnType<typeof fakeHermes> | undefined;
    const { f, call, view } = setup((id, fx) => { if (id !== 'hermes') return undefined; hermes = fakeHermes(fx()); return hermes.brain; });
    const before = (await call('/api/brain')).json;
    expect(before.found).toEqual([{ id: 'hermes', label: 'Hermes', via: 'ACP' }]);
    expect(before.brains.map((b) => b.id)).not.toContain('hermes');

    const connected = await call('/api/brain/agents/hermes/connect', 'POST');
    expect(connected.status).toBe(200);
    expect(connected.json.order.at(-1)).toBe('hermes');
    expect(connected.json.found).toEqual([]);
    expect(view(connected.json, 'hermes')).toMatchObject({ kind: 'cli', label: 'Hermes', connection: { transport: 'acp', label: 'ACP' },
      models: [{ id: 'sonnet', label: 'Sonnet' }, { id: 'opus', label: 'Opus' }] });
    expect(view(connected.json, 'hermes')).not.toHaveProperty('link');
    expect((await call('/api/brain/agents/hermes/connect', 'POST'))).toMatchObject({ status: 409, json: { error: '已连接' } });

    expect(view((await call('/api/brain/hermes/pick', 'PUT', { model: 'opus', effort: 'high' })).json, 'hermes').pick).toEqual({ model: 'opus', effort: 'high' });
    const chain = connected.json.chain;
    expect((await call('/api/brain/chain', 'PUT', { chain: ['hermes', ...chain.filter((o) => o !== 'hermes')] })).status).toBe(200);
    f.say('你好'); await f.yuan.settled();
    expect(f.replies().at(-1)).toMatchObject({ text: '你好，Banz。' });
    const pids = [...new Set(hermes?.logs().map((l) => l.pid))];
    expect(pids.some(alive)).toBe(true);

    const gone = await call('/api/brain/agents/hermes', 'DELETE');
    expect(gone.status).toBe(200);
    expect(gone.json.order).not.toContain('hermes');
    expect(gone.json.brains.map((b) => b.id)).not.toContain('hermes');
    expect(gone.json.found).toEqual([{ id: 'hermes', label: 'Hermes', via: 'ACP' }]);
    expect(f.yuan.chain.brains.hermes).toBeUndefined();
    await waitFor(() => !pids.some(alive));
    expect(f.ledger.db.prepare("SELECT count(*) AS n FROM brain_picks WHERE brain='hermes'").get()).toEqual({ n: 0 });

    f.fake.plan.push({ text: 'deepseek 在' });
    f.say('还在吗'); await f.yuan.settled();
    expect(f.replies().at(-1)).toMatchObject({ text: 'deepseek 在' });
    expect((await call('/api/brain/agents/hermes', 'DELETE'))).toMatchObject({ status: 409, json: { error: '未连接' } });
  });

  it('一键全连：按给的次序排到最后，连不上的、已连上的跳过；OpenClaw 在清单里、按 ACP 连', async () => {
    const make = (id: string) => id === 'codex' ? undefined : new ScriptedBrain(id, () => `${id} 在`);
    const { call } = setup(make, ['claude', 'codex', 'goose', 'openclaw']);
    expect((await call('/api/brain')).json.found.find((a) => a.id === 'openclaw')).toEqual({ id: 'openclaw', label: 'OpenClaw', via: 'ACP' });
    const r = await call('/api/brain/agents/connect', 'POST', { ids: ['goose', 'codex', 'not-an-agent', 'openclaw', 'claude'] });
    expect(r.status).toBe(200);
    // claude 出厂就连着，再连一次算失败，跳过不动它的位置。
    expect(r.json.order.filter((id) => ['claude', 'goose', 'openclaw'].includes(id))).toEqual(['claude', 'goose', 'openclaw']);
    expect(r.json.order.slice(-2)).toEqual(['goose', 'openclaw']);
    expect(r.json.found.map((a) => a.id)).toEqual(['codex']);
    expect((await call('/api/brain/agents/connect', 'POST', { ids: [] })).status).toBe(400);
  });

  it('表外的、本机没有的连不上', async () => {
    const { call } = setup(() => undefined, []);
    expect(await call('/api/brain/agents/not-an-agent/connect', 'POST')).toMatchObject({ status: 409, json: { error: '不是本机 agent' } });
    expect(await call('/api/brain/agents/hermes/connect', 'POST')).toMatchObject({ status: 409, json: { error: '本机没找到' } });
    expect((await call('/api/brain')).json.found).toEqual([]);
  });

  it('配置文件那家（DeepSeek）也能断开：出现在 found；再断 409；连回排最后；重启后还是断开的', async () => {
    const { f, call, mount } = setup(() => undefined, []);
    const first = (await call('/api/brain')).json;
    expect(first.order).toContain('deepseek');
    expect(first.found).toEqual([]);

    const gone = await call('/api/brain/agents/deepseek', 'DELETE');
    expect(gone.status).toBe(200);
    expect(gone.json.order).not.toContain('deepseek');
    expect(gone.json.brains.map((b) => b.id)).toContain('deepseek');
    expect(gone.json.found).toEqual([{ id: 'deepseek', label: 'DeepSeek', via: 'API', icon: expect.stringMatching(/^data:image\/svg\+xml,.*%3Ctitle%3EDeepSeek%3C%2Ftitle%3E/) }]);
    expect(await call('/api/brain/agents/deepseek', 'DELETE')).toMatchObject({ status: 409, json: { error: '未连接' } });

    const again = mount(f.open());
    expect((await again('/api/brain')).json.order).not.toContain('deepseek');

    const back = await call('/api/brain/agents/deepseek/connect', 'POST');
    expect(back.status).toBe(200);
    expect(back.json.order.at(-1)).toBe('deepseek');
    expect(back.json.found).toEqual([]);
    expect(await call('/api/brain/agents/deepseek/connect', 'POST')).toMatchObject({ status: 409, json: { error: '已连接' } });
  });

  it('没配 models.router：断开 DeepSeek 后 found 里没有它', async () => {
    const { f, call } = setup(() => undefined, []);
    f.config.models.router = null;
    const gone = await call('/api/brain/agents/deepseek', 'DELETE');
    expect(gone.status).toBe(200);
    expect(gone.json.found).toEqual([]);
  });

  it('装了没登录：照样连上，看板给原因和登录命令', async () => {
    const { call, view } = setup((id, fx) => id === 'hermes' ? fakeHermes(fx(), 'auth').brain : undefined);
    const r = await call('/api/brain/agents/hermes/connect', 'POST');
    expect(r.status).toBe(200);
    expect(view(r.json, 'hermes')).toMatchObject({ unavailable: { reason: '未登录', command: 'hermes model' }, models: [] });
  });

  it('后装的：点重新扫描才出现在 found', async () => {
    const { bin, call } = setup(() => undefined, []);
    fakeCommand(bin, 'goose');
    expect((await call('/api/brain')).json.found).toEqual([]);
    expect((await call('/api/brain/detect', 'POST')).json.found).toEqual([{ id: 'goose', label: 'goose', via: 'ACP', icon: expect.stringContaining('goose') }]);
  });

  it('断开 Claude：重启后不回来；再连上排最后', async () => {
    const { f, call, mount } = setup((id) => id === 'claude' ? new ScriptedBrain('claude', () => 'claude 在') : undefined, ['claude']);
    expect(f.yuan.chain.order()).toEqual(['deepseek', 'claude', 'codex']);
    const claude = f.yuan.chain.brains.claude as ScriptedBrain;
    expect((await call('/api/brain/agents/claude', 'DELETE')).json.order).toEqual(['deepseek']);
    expect(claude.closed).toBe(true);
    const again = mount(f.open());
    const r = (await again('/api/brain')).json;
    expect(r.order).toEqual(['deepseek']);
    expect(r.found).toEqual([{ id: 'claude', label: 'Claude', via: '原生', icon: expect.stringContaining('claude') }]);
    expect((await again('/api/brain/agents/claude/connect', 'POST')).json.order).toEqual(['deepseek', 'claude']);
  });
});

describe('当大脑专门挑', () => {
  it('专门挑了：这一轮大脑用它，工人还用这家的默认；清掉回到默认；断开一起忘掉', async () => {
    const goose = Object.assign(new ScriptedBrain('goose', () => 'goose 在'), {
      listModels: async () => [{ id: 'a', label: 'A', efforts: ['low', 'high'] }, { id: 'b', label: 'B', efforts: [] }] });
    const { f, call, view } = setup((id) => id === 'goose' ? goose : undefined, ['goose']);
    const chain = f.yuan.chain;
    const worker = { adapter: 'acp', agent: 'goose', executable: 'goose', model: null } as const;
    await call('/api/brain/agents/goose/connect', 'POST');
    await call('/api/brain/goose/pick', 'PUT', { model: 'a', effort: 'high' });
    expect(view((await call('/api/brain')).json, 'goose')).not.toHaveProperty('brain_pick');

    const picked = await call('/api/brain/goose/brain-pick', 'PUT', { model: 'b', effort: null });
    expect(view(picked.json, 'goose')).toMatchObject({ pick: { model: 'a', effort: 'high' }, brain_pick: { model: 'b', effort: null } });
    const link = await chain.link('goose');
    expect(link).toMatchObject({ model: 'b' }); expect(link).not.toHaveProperty('effort');
    expect(workerPick(f.ledger, worker)).toEqual({ model: 'a', effort: 'high' });
    expect(await call('/api/brain/goose/brain-pick', 'PUT', { model: 'b', effort: 'high' })).toMatchObject({ status: 409, json: { error: '没有这一档' } });
    expect(await call('/api/brain/goose/brain-pick', 'PUT', { model: 'c', effort: null })).toMatchObject({ status: 409 });

    const cleared = await call('/api/brain/goose/brain-pick', 'DELETE');
    expect(view(cleared.json, 'goose')).not.toHaveProperty('brain_pick');
    expect(await chain.link('goose')).toMatchObject({ model: 'a', effort: 'high' });

    await call('/api/brain/goose/brain-pick', 'PUT', { model: 'b', effort: null });
    expect((await call('/api/brain/agents/goose', 'DELETE')).status).toBe(200);
    expect(chain.brainPick('goose')).toBeUndefined();
  });
});

describe('连接方式', () => {
  function dualSetup() {
    const native = new ScriptedBrain('claude', () => '原生答'); const acp = new ScriptedBrain('claude', () => 'ACP 答');
    const s = setup((id, fx) => id === 'claude' ? new DualBrain({ native, acp, mode: () => linkModeOf(fx().ledger.db, 'claude') }) : undefined, ['claude', 'hermes']);
    s.f.yuan.chain.setChain(['claude', 'deepseek']);
    const ask = async (text: string) => { s.f.say(text); await s.f.yuan.settled(); return s.f.replies().at(-1); };
    return { ...s, native, acp, ask };
  }

  it('两条路的 agent 带 link；选 ACP 下一轮就走 ACP，选原生起不来也不退', async () => {
    const { f, call, view, native, ask } = dualSetup();
    const first = (await call('/api/brain')).json;
    expect(view(first, 'claude')).toMatchObject({ link: { mode: 'auto', options: [{ id: 'auto', label: '自动' }, { id: 'native', label: '原生' }, { id: 'acp', label: 'ACP' }] },
      connection: { transport: 'native', label: '原生' } });
    expect(await ask('一')).toMatchObject({ text: '原生答' });

    const acp = await call('/api/brain/claude/link', 'PUT', { mode: 'acp' });
    expect(view(acp.json, 'claude')).toMatchObject({ link: { mode: 'acp' }, connection: { transport: 'acp', label: 'ACP' } });
    expect(await ask('二')).toMatchObject({ text: 'ACP 答' });

    await call('/api/brain/claude/link', 'PUT', { mode: 'native' });
    native.mode = 'spawn'; f.fake.plan.push({ text: 'deepseek 接' });
    expect(await ask('三')).toMatchObject({ text: 'deepseek 接', brain: 'deepseek' });

    expect(f.ledger.db.prepare('SELECT * FROM brain_links').all()).toEqual([{ brain: 'claude', mode: 'native' }]);
    expect(view((await call('/api/brain/claude/link', 'PUT', { mode: 'auto' })).json, 'claude')).toMatchObject({ link: { mode: 'auto' } });
    expect(f.ledger.db.prepare('SELECT * FROM brain_links').all()).toEqual([]);
  });

  it('只有一条路的、没连上的不能选；请求体不对 400', async () => {
    const { call } = dualSetup();
    await call('/api/brain/agents/hermes/connect', 'POST');
    expect(await call('/api/brain/hermes/link', 'PUT', { mode: 'acp' })).toMatchObject({ status: 409, json: { error: '这家只有一种连接方式' } });
    expect(await call('/api/brain/codex/link', 'PUT', { mode: 'acp' })).toMatchObject({ status: 409 });
    expect((await call('/api/brain/claude/link', 'PUT', { mode: 'pipe' })).status).toBe(400);
  });
});

describe('通用 ACP agent', () => {
  it('没报 HTTP MCP 就挂 stdio 桥：工具来回一趟；系统提示走 session/new；存档键是 <id>-acp', async () => {
    const f = yuanFixture();
    const { brain, logs } = fakeHermes(f);
    const events: BrainEvent[] = [];
    const r = await brain.startTurn({ channel: 'web', turnId: 't1', prompt: { stable: '人设', memory: '', summary: '', turn: '', system: '' }, history: [],
      pending: [{ id: 'u1', role: 'user', text: 'tool', at: 1, seq: 1 }], tools: [echo], blockTool: () => undefined, model: 'sonnet', onEvent: (e) => { events.push(e); } }).done;
    expect(r).toMatchObject({ status: 'finished', text: '工具说：工具输入' });
    const created = logs().find((l) => l.method === 'session/new')?.params as { mcpServers: { name: string; command: string; args: string[]; env: { name: string }[] }[];
      systemPrompt: { content: { text: string }[] } };
    expect(created.mcpServers[0]).toMatchObject({ name: 'yuan', command: process.execPath });
    expect(created.mcpServers[0]?.args[0]).toMatch(/mcp-bridge\.mjs$/);
    expect(created.mcpServers[0]?.env.map((e) => e.name)).toEqual(['YUAN_MCP_URL', 'YUAN_MCP_TOKEN']);
    expect(created.systemPrompt.content[0]?.text).toContain('人设');
    const mcp = logs().find((l) => l.method === 'mcp');
    expect(mcp?.list?.tools.map((t) => t.name)).toEqual(['echo']);
    expect(mcp?.call).toEqual({ content: [{ type: 'text', text: '工具输入' }], isError: false });
    expect(f.ledger.db.prepare('SELECT brain FROM brain_sessions').all()).toEqual([{ brain: 'hermes-acp' }]);
    await brain.close();
  });

  it('报了 HTTP MCP 就走 HTTP；没有模型选项就给一个默认模型', async () => {
    const f = yuanFixture();
    const http = fakeHermes(f, 'http');
    await http.brain.startTurn({ channel: 'web', turnId: 't1', prompt: { stable: '', memory: '', summary: '', turn: '', system: '' }, history: [],
      pending: [{ id: 'u1', role: 'user', text: '你好', at: 1, seq: 1 }], tools: [], blockTool: () => undefined, model: '', onEvent: () => {} }).done;
    const created = http.logs().find((l) => l.method === 'session/new')?.params as { mcpServers: { type: string; url: string }[] };
    expect(created.mcpServers[0]).toMatchObject({ type: 'http', url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/web$/) });
    await http.brain.close();
    const bare = fakeHermes(f, 'bare').brain;
    expect(await bare.listModels()).toEqual([{ id: '', label: '默认', efforts: [] }]);
    await bare.close();
  });
});

describe('读额度（/usage）', () => {
  const prompts = (logs: Log[]) => logs.filter((l) => l.method === 'session/prompt');
  it('agent 声明了 usage 命令：发 /usage，读回每组每个窗口的额度', async () => {
    const { f } = setup(() => undefined);
    const { brain, logs } = fakeHermes(f, 'usage-cmd');
    const readings = await brain.readQuota();
    expect(readings.map((r) => [r.window, r.windowMins, r.usedPct])).toEqual([
      ['Gemini Models/10080', 10080, 44], ['Gemini Models/300', 300, 9], ['Claude and GPT models/10080', 10080, 50], ['Claude and GPT models/300', 300, 0]]);
    expect(prompts(logs()).map((l) => (l as unknown as { text: string }).text)).toEqual(['/usage']);
  });
  it('agent 没声明 usage：不发 /usage，不报额度', async () => {
    const { f } = setup(() => undefined);
    const { brain, logs } = fakeHermes(f, 'no-usage-cmd');
    expect(await brain.readQuota()).toEqual([]);
    expect(prompts(logs())).toEqual([]);
  });
});
