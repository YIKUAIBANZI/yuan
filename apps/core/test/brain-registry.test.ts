import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BrainResponse, BrainView, RegistryResponse } from '@yuan/shared';
import { AcpBrain } from '../src/agent/brain/acp.ts';
import { addedAgents, agentOf, findIn, scanAgents } from '../src/agent/brain/catalog.ts';
import { brainOrder, type AgentShelf } from '../src/agent/brain/chain.ts';
import { getSetting } from '../src/settings/store.ts';
import { providerWorkers } from '../src/workers/registry.ts';
import { BrainPermits } from '../src/agent/brain/permits.ts';
import { voiceReply } from '../src/agent/voice.ts';
import { agentInstaller } from '../src/agent/brain/install.ts';
import { agentRegistry, registryView } from '../src/agent/brain/registry.ts';
import type { RegistryContext, RegistryEntry } from '../src/agent/brain/registry.ts';
import type { BrainProvider } from '../src/agent/brain/types.ts';
import { mountBrain } from '../src/http/brain.ts';
import { memoryBaseUrl, memoryText } from '../src/memory/llm.ts';
import { yuanFixture } from './agent-helpers.ts';
import { fakeKeychain, testLive } from './helpers.ts';

// ACP 登记处：名单缓存、每家能不能加、从登记处加一家、版本更新。
vi.setConfig({ testTimeout: 30000 });
const fakeAcp = fileURLToPath(new URL('./fakes/fake-acp-brain.mjs', import.meta.url));
afterEach(() => { vi.restoreAllMocks(); });

type Raw = Record<string, unknown>;
const entry = (over: Raw = {}): Raw => ({ id: 'agent-x', name: 'Agent X', version: '1.0.0', description: '一家', distribution: { npx: { package: 'agent-x@1.0.0', args: ['--acp'] } }, ...over });
const script = (dir: string, name: string, body: string) => { const p = join(dir, name); writeFileSync(p, `#!/bin/sh\n${body}\n`); chmodSync(p, 0o755); return p; };
const arch = process.arch === 'arm64' ? 'aarch64' : process.arch === 'x64' ? 'x86_64' : process.arch;
const here = `${process.platform === 'win32' ? 'windows' : process.platform}-${arch}`;

describe('名单缓存', () => {
  it('5 分钟内用上次的，过了重拉；写坏的一家只丢它自己', async () => {
    let at = 1_000_000; let fetched = 0;
    const registry = agentRegistry(async () => { fetched++; return { agents: [entry(), { id: 'bad id!', name: 1 }, entry({ id: 'agent-y', name: 'Y' })] }; }, () => at);
    expect(registry.cached()).toBeUndefined();
    expect((await registry.list()).map((e) => e.id)).toEqual(['agent-x', 'agent-y']);
    at += 4 * 60_000;
    await registry.list();
    expect(fetched).toBe(1);
    expect(registry.cached()?.length).toBe(2);
    at += 61_000;
    await registry.list();
    expect(fetched).toBe(2);
  });

  it('拉不到就抛，已有的缓存还在', async () => {
    let at = 0; let up = true;
    const registry = agentRegistry(async () => { if (!up) throw new Error('断网'); return { agents: [entry()] }; }, () => at);
    await registry.list();
    up = false; at += 6 * 60_000;
    await expect(registry.list()).rejects.toThrow('断网');
    expect(registry.cached()).toHaveLength(1);
  });
});

describe('能不能加', () => {
  const view = (entries: Raw[], have: string[], connected: string[] = [], added: RegistryContext['added'] = []) => {
    const parsed = entries.map((e) => e as unknown as RegistryEntry);
    const ctx: RegistryContext = { find: (c) => have.includes(c) ? `/bin/${c}` : undefined, connected: (id) => connected.includes(id), added };
    return Object.fromEntries(registryView(parsed, ctx).map((v) => [v.id, v]));
  };

  it('对得上清单：连着的是 added，装着没连的是 ready 本机', () => {
    const goose = entry({ id: 'goose', name: 'goose', distribution: { binary: { [here]: { cmd: './goose', args: ['acp'] } } } });
    expect(view([goose], ['goose'], ['goose']).goose).toMatchObject({ state: 'added' });
    expect(view([goose], ['goose']).goose).toMatchObject({ state: 'ready', via: '本机' });
  });

  it('有 npx 且本机找得到 npx 是 ready（npx）；没有 npx 的是 missing', () => {
    expect(view([entry()], ['npx'])['agent-x']).toMatchObject({ state: 'ready', via: 'npx' });
    expect(view([entry()], [])['agent-x']).toMatchObject({ state: 'missing' });
    expect(view([entry({ distribution: { uvx: { package: 'agent-x' } } })], ['uvx'])['agent-x']).toMatchObject({ state: 'ready', via: 'uvx' });
  });

  it('只有二进制：本机没有就是 missing，装着就是 ready', () => {
    const bin = entry({ distribution: { binary: { [here]: { cmd: './agent-x-bin' } } } });
    expect(view([bin], [])['agent-x']).toMatchObject({ state: 'missing' });
    expect(view([bin], ['agent-x-bin'])['agent-x']).toMatchObject({ state: 'ready', via: '本机' });
  });

  it('claude-acp、codex-acp、pi-acp 没有本机 CLI 就是 missing，不退到 npx', () => {
    const pk = (id: string) => entry({ id, name: id, distribution: { npx: { package: `${id}@1` } } });
    const v = view([pk('claude-acp'), pk('codex-acp'), pk('pi-acp')], ['npx']);
    for (const id of ['claude-acp', 'codex-acp', 'pi-acp']) expect(v[id]).toMatchObject({ state: 'missing' });
    const have = view([pk('claude-acp'), pk('codex-acp')], ['npx', 'claude', 'codex']);
    expect(have['claude-acp']).toMatchObject({ state: 'ready', via: '本机' });
    expect(have['codex-acp']).toMatchObject({ state: 'ready', via: '本机' });
  });

  it('opencode-v2 不列；链接取网站、没有网站取仓库；加过的是 added', () => {
    const v = view([entry({ id: 'opencode-v2' }), entry({ website: 'https://w', repository: 'https://r' }), entry({ id: 'agent-y', repository: 'https://r2' }), entry({ id: 'agent-z' })], ['npx'],
      [], [{ id: 'agent-z', label: 'Z', command: '/x', args: [], registry: { id: 'agent-z', version: '1.0.0' } }]);
    expect(v['opencode-v2']).toBeUndefined();
    expect(v['agent-x']).toMatchObject({ link: 'https://w' });
    expect(v['agent-y']).toMatchObject({ link: 'https://r2' });
    expect(v['agent-z']).toMatchObject({ state: 'added' });
    expect(v['agent-z']).not.toHaveProperty('link');
  });
});

/** 临时 bin 当本机；加进来的 agent 按存的 npx 路径起，npx 是个脚本：记下参数，再换成假 ACP agent。 */
function setup(entries: Raw[], npx: (dir: string, record: string) => string, download?: (url: string) => Promise<Response>) {
  const bin = mkdtempSync(join(tmpdir(), 'yuan-bin-'));
  const record = join(bin, 'npx-args.txt');
  script(bin, 'npx', npx(bin, record));
  let found = scanAgents([bin]);
  const held: { f?: ReturnType<typeof yuanFixture> } = {};
  const make = (id: string): BrainProvider | undefined => {
    const a = agentOf(id); const f = held.f;
    if (!a?.args || !f || !addedAgents(f.ledger.db).some((x) => x.id === id)) return undefined;
    return new AcpBrain({ dataDir: f.dataDir, db: f.ledger.db, env: { PATH: process.env.PATH, HOME: f.dataDir }, kind: { id, command: a.command, args: a.args, login: a.login } });
  };
  const shelf: AgentShelf = { installed: () => [...found.keys()], rescan: () => { found = scanAgents([bin]); }, make, path: (id) => found.get(id), find: (c) => findIn([bin], c) };
  const f = yuanFixture({ agents: shelf });
  held.f = f;
  const live = testLive(f.config);
  // 照 start.ts：工人表随模型页开着的提供方现算。
  Object.defineProperty(live.workers, 'workers', { get: () => providerWorkers(brainOrder(f.ledger.db).filter((id) => !(getSetting(f.ledger, 'brain.off') ?? []).includes(id)), f.yuan.apiModels().map((m) => m.id), 'claude') });
  let at = 1_000_000;
  let list: Raw[] = entries;
  let down = false;
  const registry = agentRegistry(async () => { if (down) throw new Error('断网'); return { agents: list }; }, () => at);
  const agentsDir = join(f.dataDir, 'agents');
  const app = new Hono();
  mountBrain(app, { chain: f.yuan.chain, models: f.yuan.models, permits: new BrainPermits(f.ledger, { onChange: () => {} }), ledger: f.ledger, live,
    security: { env: {}, runSecurity: fakeKeychain().runSecurity }, registry, ...(download && { installer: agentInstaller({ dir: agentsDir, download }) }), changed: () => {} });
  const call = async (path: string, method = 'GET', body?: unknown) => {
    const res = await app.request(path, { method, ...(body !== undefined && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
    return { status: res.status, json: await res.json() as BrainResponse & RegistryResponse & { error?: string } };
  };
  const view = (r: BrainResponse, id: string) => r.brains.find((b) => b.id === id) as BrainView;
  return { f, live, call, view, record, bin, agentsDir, ls: (id: string) => existsSync(join(agentsDir, id)) ? readdirSync(join(agentsDir, id)) : null, publish: (next: Raw[]) => { list = next; at += 6 * 60_000; }, offline: () => { down = true; at += 6 * 60_000; } };
}
const runFake = (_dir: string, record: string) => `echo "$@" > "${record}"\nexec "${process.execPath}" "${fakeAcp}"`;

describe('从登记处加', () => {
  it('npx 的加上：id 就是登记处 id，带登记信息和图标，起法是 -y 包名 参数', async () => {
    const t = setup([entry({ icon: 'https://i/x.svg' })], runFake);
    const list = await t.call('/api/brain/registry');
    expect(list.json.agents).toMatchObject([{ id: 'agent-x', state: 'ready', via: 'npx', icon: '/api/brain/icons/agent-x' }]);

    const r = await t.call('/api/brain/registry/agent-x/add', 'POST');
    expect(r.status).toBe(200);
    expect(t.view(r.json, 'agent-x')).toMatchObject({ label: 'Agent X', registry: { id: 'agent-x', version: '1.0.0' }, icon: '/api/brain/icons/agent-x' });
    expect(t.view(r.json, 'agent-x').registry).not.toHaveProperty('latest');
    expect(r.json.order).toContain('agent-x');
    expect(Object.keys(t.live.workers.workers)).toContain('agent-x');
    expect(addedAgents(t.f.ledger.db)[0]).toMatchObject({ id: 'agent-x', args: ['-y', 'agent-x@1.0.0', '--acp'], registry: { id: 'agent-x', version: '1.0.0' } });
    expect(readFileSync(t.record, 'utf8').trim()).toBe('-y agent-x@1.0.0 --acp');
    expect((await t.call('/api/brain/registry')).json.agents[0]).toMatchObject({ state: 'added' });
  });

  it('登记处出了新版本：页上带 latest；再加一次更新到新版本、latest 没了', async () => {
    const t = setup([entry()], runFake);
    await t.call('/api/brain/registry/agent-x/add', 'POST');
    t.publish([entry({ version: '1.1.0', distribution: { npx: { package: 'agent-x@1.1.0', args: ['--acp'] } } })]);
    await t.call('/api/brain/registry');
    const r = await t.call('/api/brain/agents/connect', 'POST', { ids: ['none'] });
    expect(t.view(r.json, 'agent-x').registry).toEqual({ id: 'agent-x', version: '1.0.0', latest: '1.1.0' });

    const up = await t.call('/api/brain/registry/agent-x/add', 'POST');
    expect(up.status).toBe(200);
    expect(t.view(up.json, 'agent-x').registry).toEqual({ id: 'agent-x', version: '1.1.0' });
    expect(addedAgents(t.f.ledger.db)).toHaveLength(1);
    expect(addedAgents(t.f.ledger.db)[0]?.args).toEqual(['-y', 'agent-x@1.1.0', '--acp']);
  });

  it('npx 起不来：422 起不来，定义、工人、次序里什么都不留', async () => {
    const t = setup([entry()], () => 'exit 1');
    const r = await t.call('/api/brain/registry/agent-x/add', 'POST');
    expect(r).toMatchObject({ status: 422, json: { error: '起不来' } });
    expect(addedAgents(t.f.ledger.db)).toEqual([]);
    expect(Object.keys(t.live.workers.workers)).not.toContain('agent-x');
    expect((await t.call('/api/brain')).json.order).not.toContain('agent-x');
    expect(agentOf('agent-x')).toBeUndefined();
  });

  it('登记处没有的 404；只有别的平台二进制的本机起不了，409，不存东西', async () => {
    const t = setup([entry({ id: 'binary-only', distribution: { binary: { 'nowhere-x86': { cmd: './b' } } } })], runFake);
    expect(await t.call('/api/brain/registry/nope/add', 'POST')).toMatchObject({ status: 404 });
    expect((await t.call('/api/brain/registry/binary-only/add', 'POST')).status).toBe(409);
    expect(addedAgents(t.f.ledger.db)).toEqual([]);
  });
});

describe('登记处连不上', () => {
  it('GET 回空名单和一句话；添加回 502', async () => {
    const t = setup([entry()], runFake);
    t.offline();
    expect(await t.call('/api/brain/registry')).toMatchObject({ status: 200, json: { agents: [], error: '登记处连不上' } });
    expect((await t.call('/api/brain/registry/agent-x/add', 'POST')).status).toBe(502);
  });
});

describe('只给安装包的：现下现装', () => {
  /** 包里 bin/agent 是个脚本，exec 假 ACP agent（fail 时直接退出，握不上手）。 */
  const pack = (fail = false) => {
    const d = mkdtempSync(join(tmpdir(), 'pkg-'));
    mkdirSync(join(d, 'src/bin'), { recursive: true });
    writeFileSync(join(d, 'src/bin/agent'), fail ? '#!/bin/sh\nexit 1\n' : `#!/bin/sh\nexec "${process.execPath}" "${fakeAcp}"\n`);
    chmodSync(join(d, 'src/bin/agent'), 0o644);
    execFileSync('/usr/bin/tar', ['-czf', join(d, 'a.tgz'), '-C', join(d, 'src'), '.']);
    const bytes = readFileSync(join(d, 'a.tgz'));
    return { bytes, sha: createHash('sha256').update(bytes).digest('hex') };
  };
  const bin = (version: string, sha?: string, archive = 'https://example.test/a.tgz') => entry({ version, distribution: { binary: { [here]: { archive, cmd: './bin/agent', args: ['--x'], ...(sha && { sha256: sha }) } } } });
  const serve = (bytes: Buffer, status = 200) => async () => new Response(status === 200 ? new Uint8Array(bytes) : 'no', { status });

  it('带校验值的是 ready（下载），没带的是 missing 也加不了', async () => {
    const p = pack();
    let t = setup([bin('1.0.0', p.sha)], runFake, serve(p.bytes));
    expect((await t.call('/api/brain/registry')).json.agents[0]).toMatchObject({ state: 'ready', via: '下载' });
    t = setup([bin('1.0.0')], runFake, serve(p.bytes));
    expect((await t.call('/api/brain/registry')).json.agents[0]).toMatchObject({ state: 'missing' });
    expect((await t.call('/api/brain/registry/agent-x/add', 'POST')).status).toBe(409);
  });

  it('添加：装到数据目录的 agents/<id>/<版本>/，连上，定义里的命令就在那里', async () => {
    const p = pack();
    const t = setup([bin('1.0.0', p.sha)], runFake, serve(p.bytes));
    const r = await t.call('/api/brain/registry/agent-x/add', 'POST');
    expect(r.status).toBe(200);
    expect(t.view(r.json, 'agent-x')).toMatchObject({ label: 'Agent X', registry: { id: 'agent-x', version: '1.0.0' } });
    expect(addedAgents(t.f.ledger.db)[0]).toMatchObject({ id: 'agent-x', command: join(t.agentsDir, 'agent-x/1.0.0/bin/agent'), args: ['--x'] });
    expect(t.ls('agent-x')).toEqual(['1.0.0']);
    expect((await t.call('/api/brain/registry')).json.agents[0]).toMatchObject({ state: 'added' });
  });

  it('登记处出新版后再添加：换到新版本，只剩新版本目录', async () => {
    const p = pack();
    const t = setup([bin('1.0.0', p.sha)], runFake, serve(p.bytes));
    await t.call('/api/brain/registry/agent-x/add', 'POST');
    t.publish([bin('1.1.0', p.sha)]);
    expect((await t.call('/api/brain/registry/agent-x/add', 'POST')).status).toBe(200);
    expect(addedAgents(t.f.ledger.db)[0]?.command).toBe(join(t.agentsDir, 'agent-x/1.1.0/bin/agent'));
    expect(t.ls('agent-x')).toEqual(['1.1.0']);
  });

  it('移除：定义没了，安装目录也没了', async () => {
    const p = pack();
    const t = setup([bin('1.0.0', p.sha)], runFake, serve(p.bytes));
    await t.call('/api/brain/registry/agent-x/add', 'POST');
    expect((await t.call('/api/brain/agents/agent-x', 'DELETE')).status).toBe(200);
    expect(addedAgents(t.f.ledger.db)).toEqual([]);
    expect(t.ls('agent-x')).toBeNull();
  });

  it('校验值对不上：422，页上没多出这一家，也没留下东西', async () => {
    const p = pack();
    const t = setup([bin('1.0.0', '0'.repeat(64))], runFake, serve(p.bytes));
    expect(await t.call('/api/brain/registry/agent-x/add', 'POST')).toMatchObject({ status: 422, json: { error: '校验值对不上' } });
    expect(addedAgents(t.f.ledger.db)).toEqual([]);
    expect((await t.call('/api/brain')).json.order).not.toContain('agent-x');
    expect(t.ls('agent-x') ?? []).toEqual([]);
  });

  it('下载不了：502', async () => {
    const p = pack();
    const t = setup([bin('1.0.0', p.sha)], runFake, serve(p.bytes, 404));
    expect(await t.call('/api/brain/registry/agent-x/add', 'POST')).toMatchObject({ status: 502, json: { error: '下载不了' } });
    expect(addedAgents(t.f.ledger.db)).toEqual([]);
  });

  it('装好了握不上手：422 起不来，连装的目录一起清掉', async () => {
    const p = pack(true);
    const t = setup([bin('1.0.0', p.sha)], runFake, serve(p.bytes));
    expect(await t.call('/api/brain/registry/agent-x/add', 'POST')).toMatchObject({ status: 422, json: { error: '起不来' } });
    expect(addedAgents(t.f.ledger.db)).toEqual([]);
    expect(t.ls('agent-x')).toBeNull();
  });

  it('登记处二进制报 authMethods：详情带 auth_methods；POST /login 支持快成、快错与 pending 后自动亮起', async () => {
    const authFile = join(mkdtempSync(join(tmpdir(), 'pkg-auth-')), 'authed');
    const d = mkdtempSync(join(tmpdir(), 'pkg-'));
    mkdirSync(join(d, 'src/bin'), { recursive: true });
    writeFileSync(join(d, 'src/bin/agy_acp_server.par'), `#!/bin/sh\nexec "${process.execPath}" "${fakeAcp}" --mode=auth-methods --auth-file="${authFile}" "$@"\n`);
    chmodSync(join(d, 'src/bin/agy_acp_server.par'), 0o644);
    execFileSync('/usr/bin/tar', ['-czf', join(d, 'a.tgz'), '-C', join(d, 'src'), '.']);
    const bytes = readFileSync(join(d, 'a.tgz'));
    const sha = createHash('sha256').update(bytes).digest('hex');
    const agyEntry = entry({ id: 'antigravity-acp', name: 'Google Antigravity', version: '1.5.2',
      distribution: { binary: { [here]: { archive: 'https://example.test/agy.tgz', sha256: sha, cmd: './bin/agy_acp_server.par' } } } });
    const t = setup([agyEntry], runFake, serve(bytes));

    const added = await t.call('/api/brain/registry/antigravity-acp/add', 'POST');
    expect(added.status).toBe(200);
    const before = t.view(added.json, 'antigravity-acp');
    expect(before.unavailable).toMatchObject({ reason: '未登录', login: true });
    expect(before.unavailable).not.toHaveProperty('command');
    expect(before.unavailable?.auth_methods?.map((m) => m.id)).toEqual(['oauth-personal', 'slow-oauth', 'api-key', 'tui']);
    expect(added.json.background.notice.options.map(o => o.id)).not.toContain('antigravity-acp');

    // 缺少环境变量的登录方式立刻 422 回原因。
    expect(await t.call('/api/brain/antigravity-acp/login', 'POST', { methodId: 'api-key' }))
      .toMatchObject({ status: 422, json: { error: expect.stringContaining('GEMINI_API_KEY not set') } });
    // 不存在的方式立刻 422。
    expect(await t.call('/api/brain/antigravity-acp/login', 'POST', { methodId: 'tui' }))
      .toMatchObject({ status: 422, json: { error: '不支持这种登录方式' } });

    // 需要浏览器等待的方式返回 pending，完成后重拉 /api/brain 变已登录并列出模型。
    expect(await t.call('/api/brain/antigravity-acp/login', 'POST', { methodId: 'slow-oauth' }))
      .toMatchObject({ status: 200, json: { pending: true } });
    await vi.waitFor(async () => {
      const snap = await t.call('/api/brain');
      const v = t.view(snap.json, 'antigravity-acp');
      expect(v.unavailable).toBeUndefined();
      expect(v.models.map((m) => m.id)).toEqual(['sonnet', 'opus']);
    }, { timeout: 5000 });

    const id = 'antigravity-acp';
    const selection = { id, model: 'opus', effort: 'high' };
    const notice = await t.call('/api/brain/notice', 'PUT', selection);
    expect(notice.status).toBe(200);
    expect(notice.json.background.notice).toMatchObject({ custom: true, value: id, pick: { model: 'opus', effort: 'high' } });
    expect(notice.json.background.notice.options).toContainEqual({ id, label: 'Google Antigravity' });
    const { config, dataDir, yuan, ledger } = t.f;
    expect(await voiceReply({ config, dataDir, chain: yuan.chain, models: yuan.models, ledger, env: {} },
      { prompt: '测试系统回复', fallback: '原句' })).toBe('你好，Banz。');
    expect(ledger.db.prepare("SELECT provider,model FROM model_calls WHERE role='notice'").all()).toEqual([{ provider: id, model: 'opus' }]);

    const consolidate = await t.call('/api/brain/consolidate', 'PUT', selection);
    expect(consolidate.status).toBe(200);
    expect(consolidate.json.background.consolidate).toMatchObject({ value: id, pick: { model: 'opus', effort: 'high' } });
    expect(await memoryBaseUrl(config)).toBeNull();
    expect(await memoryText({ config, env: {}, system: '你整理记忆', prompt: '测试整理记忆' })).toBe('你好，Banz。');

    const disabled = await t.call(`/api/brain/${id}/enabled`, 'PUT', { on: false });
    expect(disabled.status).toBe(200);
    expect(disabled.json.background.notice.options.map(o => o.id)).not.toContain(id);
    expect(disabled.json.background.consolidate.options.map(o => o.id)).not.toContain(id);
  });

  it('登记处二进制不报 authMethods 时，兜底登录命令带完整安装路径而不是裸文件名', async () => {
    const d = mkdtempSync(join(tmpdir(), 'pkg-'));
    mkdirSync(join(d, 'src/bin'), { recursive: true });
    writeFileSync(join(d, 'src/bin/raw_server'), `#!/bin/sh\nexec "${process.execPath}" "${fakeAcp}" --mode=auth\n`);
    chmodSync(join(d, 'src/bin/raw_server'), 0o644);
    execFileSync('/usr/bin/tar', ['-czf', join(d, 'a.tgz'), '-C', join(d, 'src'), '.']);
    const bytes = readFileSync(join(d, 'a.tgz'));
    const sha = createHash('sha256').update(bytes).digest('hex');
    const rawEntry = entry({ id: 'raw-bin', name: 'Raw Bin', version: '1.0.0',
      distribution: { binary: { [here]: { archive: 'https://example.test/raw.tgz', sha256: sha, cmd: './bin/raw_server' } } } });
    const t = setup([rawEntry], runFake, serve(bytes));

    const added = await t.call('/api/brain/registry/raw-bin/add', 'POST');
    expect(added.status).toBe(200);
    expect(t.view(added.json, 'raw-bin').unavailable?.command).toBe(join(t.agentsDir, 'raw-bin/1.0.0/bin/raw_server'));
  });
});
