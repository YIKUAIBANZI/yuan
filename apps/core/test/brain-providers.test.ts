import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BrainResponse, BrainView } from '@yuan/shared';
import { AcpBrain } from '../src/agent/brain/acp.ts';
import { addedAgents, agentOf, findIn, scanAgents } from '../src/agent/brain/catalog.ts';
import { brainOrder, type AgentShelf, type Link } from '../src/agent/brain/chain.ts';
import { ClaudeCodeBrain } from '../src/agent/brain/claude.ts';
import { CodexBrain } from '../src/agent/brain/codex.ts';
import { BrainPermits } from '../src/agent/brain/permits.ts';
import { agentRegistry } from '../src/agent/brain/registry.ts';
import type { BrainProvider } from '../src/agent/brain/types.ts';
import { splitCommand } from '../src/http/brain-agents.ts';
import { mountBrain } from '../src/http/brain.ts';
import { getSetting } from '../src/settings/store.ts';
import { providerWorkers } from '../src/workers/registry.ts';
import type { ModelKeys } from '../src/secrets.ts';
import { yuanFixture } from './agent-helpers.ts';
import { fakeCommand, fakeKeychain, testLive } from './helpers.ts';
import { ScriptedBrain } from './fakes/scripted-brain.ts';
import { SLOW } from './slow.ts';

// 模型页的「提供方」：停用、显示名、型号偏好、主人填命令加的、版本和账号。
vi.setConfig({ testTimeout: 30000 * SLOW });
const fakeAcp = fileURLToPath(new URL('./fakes/fake-acp-brain.mjs', import.meta.url));
const fakeClaude = fileURLToPath(new URL('./fakes/fake-claude.mjs', import.meta.url));
const fakeCodex = fileURLToPath(new URL('./fakes/fake-codex.mjs', import.meta.url));
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

type Fixture = ReturnType<typeof yuanFixture>;
type Reply = BrainResponse & { error?: string };

/** 临时 bin 目录当本机；hermes、omp 等清单里的家连到真进程的假 ACP agent，主人加的按它存的命令起，claude、codex 由 native 给。 */
function setup(installed: string[] = ['hermes', 'omp'], native: (id: string, f: Fixture) => BrainProvider | undefined = () => undefined) {
  const bin = mkdtempSync(join(tmpdir(), 'yuan-bin-'));
  for (const name of installed) fakeCommand(bin, name, '');
  let found = scanAgents([bin]);
  const keys = new Map<string, string>();
  const modelKeys: ModelKeys = { get: async (id) => keys.get(id), set: async (id, key) => { keys.set(id, key); }, delete: async (id) => { keys.delete(id); } };
  const acp = (f: Fixture, id: string, command: string, args: string[], login: string) => new AcpBrain({ dataDir: f.dataDir, db: f.ledger.db,
    env: { PATH: process.env.PATH, HOME: f.dataDir }, kind: { id, command, args, login } });
  const held: { f?: Fixture } = {};
  const make = (id: string): BrainProvider | undefined => {
    const a = agentOf(id);
    const f = held.f;
    if (!a || !f) return undefined;
    if (addedAgents(f.ledger.db).some((x) => x.id === id)) return a.args ? acp(f, id, a.command, a.args, a.login) : undefined;
    if (a.transports.includes('native') || !a.args) return native(id, f);
    return acp(f, id, process.execPath, [fakeAcp], a.login);
  };
  const shelf: AgentShelf = { installed: () => [...found.keys()], rescan: () => { found = scanAgents([bin]); }, make,
    path: (id) => found.get(id), find: (c) => findIn([bin], c) };
  const f = yuanFixture({ agents: shelf, modelKeys });
  held.f = f;
  const live = testLive(f.config);
  // 照 start.ts：工人表随模型页开着的提供方现算。
  Object.defineProperty(live.workers, 'workers', { get: () => providerWorkers(brainOrder(f.ledger.db).filter((id) => !(getSetting(f.ledger, 'brain.off') ?? []).includes(id)), f.yuan.apiModels().map((m) => m.id), 'claude') });
  const app = new Hono();
  mountBrain(app, { chain: f.yuan.chain, models: f.yuan.models, permits: new BrainPermits(f.ledger, { onChange: () => {} }), ledger: f.ledger, live,
    security: { env: {}, runSecurity: fakeKeychain().runSecurity }, registry: agentRegistry(async () => ({ agents: [] })), changed: () => {} });
  const call = async (path: string, method = 'GET', body?: unknown) => {
    const res = await app.request(path, { method, ...(body !== undefined && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
    return { status: res.status, json: await res.json() as Reply };
  };
  const view = (r: BrainResponse, id: string) => r.brains.find((b) => b.id === id) as BrainView;
  const workers = () => Object.keys(live.workers.workers);
  const links = async (api: Map<string, Link[]> = new Map()) => (await f.yuan.chain.links(api)).links.map((l) => l.brain);
  const first = async (id: string) => {
    const chain = (await call('/api/brain')).json.chain;
    expect((await call('/api/brain/chain', 'PUT', { chain: [id, ...chain.filter((o) => o !== id)] })).status).toBe(200);
  };
  const running = (worker: string) => f.ledger.db.prepare("INSERT INTO assignments(id, ticket_id, worker, node_id, status, started_at) VALUES (?, 't1', ?, 'n1', 'running', '2026-01-01T00:00:00Z')").run(`a-${worker}`, worker);
  return { f, bin, shelf, call, view, workers, links, first, running, live };
}

describe('停用', () => {
  it('停用留在页上和次序里，降级链跳过它、工人表拿掉它；重新启用都回来', async () => {
    const { f, call, view, workers, links } = setup();
    await call('/api/brain/agents/hermes/connect', 'POST'); await call('/api/brain/agents/omp/connect', 'POST');
    f.yuan.chain.setChain(['hermes', 'omp']);
    const { hermes, omp } = f.yuan.chain.brains;
    expect(workers()).toEqual(expect.arrayContaining(['hermes', 'omp']));
    expect(await links()).toEqual([hermes, omp]);

    const off = await call('/api/brain/hermes/enabled', 'PUT', { on: false });
    expect(off.status).toBe(200);
    expect(view(off.json, 'hermes')).toMatchObject({ off: true, models: [] });
    expect(off.json.order).toContain('hermes');
    expect(await links()).toEqual([omp]);
    expect(workers()).not.toContain('hermes');
    expect(workers()).toContain('omp');

    const on = await call('/api/brain/hermes/enabled', 'PUT', { on: true });
    expect(view(on.json, 'hermes')).not.toHaveProperty('off');
    expect(view(on.json, 'hermes').models.map((m) => m.id)).toEqual(['sonnet', 'opus']);
    expect(await links()).toEqual([hermes, omp]);
    expect(workers()).toContain('hermes');
  });

  it('它的工人手上有活就不让停用；没连上的 agent 也不行', async () => {
    const { f, call, view, workers, running } = setup();
    await call('/api/brain/agents/hermes/connect', 'POST');
    running('hermes');
    expect(await call('/api/brain/hermes/enabled', 'PUT', { on: false })).toMatchObject({ status: 409, json: { error: '它手上还有活' } });
    expect(f.yuan.chain.isOff('hermes')).toBe(false);
    expect(workers()).toContain('hermes');
    f.ledger.db.prepare("UPDATE assignments SET status = 'done', ended_at = '2026-01-01T00:01:00Z'").run();
    expect(view((await call('/api/brain/hermes/enabled', 'PUT', { on: false })).json, 'hermes').off).toBe(true);

    expect(await call('/api/brain/omp/enabled', 'PUT', { on: false })).toMatchObject({ status: 409, json: { error: '未连接' } });
    expect((await call('/api/brain/hermes/enabled', 'PUT', { on: 'no' })).status).toBe(400);
  });

  it('自己加的 API 模型和配置文件那家也能停用：留在次序里，降级链不再用它', async () => {
    const { f, call, view } = setup([]);
    f.fake.plan.push({ text: 'ok' });
    const added = await call('/api/brain/models', 'POST', { api: 'openai-completions', url: `${f.fake.baseUrl}/v1`, full_url: false, model: 'my-model', label: '', max_tokens: 4000, key: 'sk-test-abc123456789' });
    expect(added).toMatchObject({ status: 200 });
    const id = added.json.brains.filter((b) => b.custom).at(-1)?.id ?? '';
    f.yuan.chain.setChain([id, 'deepseek']);
    const link = (brain: BrainProvider): Link => ({ brain, model: 'm', provider: 'x' });
    const api = new Map([[id, [link(new ScriptedBrain(id, () => ''))]], ['deepseek', [link(new ScriptedBrain('deepseek', () => ''))]]]);
    const ids = async () => (await f.yuan.chain.links(api)).links.map((l) => l.brain.id);
    expect(await ids()).toEqual(expect.arrayContaining([id, 'deepseek']));

    const off = await call(`/api/brain/${id}/enabled`, 'PUT', { on: false });
    expect(view(off.json, id).off).toBe(true);
    expect(off.json.order).toContain(id);
    expect(await ids()).not.toContain(id);
    expect(await ids()).toContain('deepseek');

    const ds = await call('/api/brain/deepseek/enabled', 'PUT', { on: false });
    expect(view(ds.json, 'deepseek').off).toBe(true);
    expect(ds.json.order).toContain('deepseek');
    expect(await ids()).not.toContain('deepseek');
    expect(view((await call(`/api/brain/${id}/enabled`, 'PUT', { on: true })).json, id)).not.toHaveProperty('off');
    expect(await ids()).toContain(id);
  });
});

describe('显示名', () => {
  it('改了 label 变、name 还是本名；清空回到本名；超长和 API 模型都不行', async () => {
    const { f, call, view } = setup();
    await call('/api/brain/agents/hermes/connect', 'POST');
    const named = await call('/api/brain/hermes/label', 'PUT', { label: '  我的 Hermes ' });
    expect(view(named.json, 'hermes')).toMatchObject({ label: '我的 Hermes', name: 'Hermes' });
    expect(view((await call('/api/brain')).json, 'hermes')).toMatchObject({ label: '我的 Hermes', name: 'Hermes' });

    const cleared = await call('/api/brain/hermes/label', 'PUT', { label: '' });
    expect(view(cleared.json, 'hermes')).toMatchObject({ label: 'Hermes', name: 'Hermes' });

    expect((await call('/api/brain/hermes/label', 'PUT', { label: 'x'.repeat(64) })).status).toBe(200);
    expect(await call('/api/brain/hermes/label', 'PUT', { label: 'x'.repeat(65) })).toMatchObject({ status: 400, json: { error: '名字最多 64 个字' } });

    f.fake.plan.push({ text: 'ok' });
    const added = await call('/api/brain/models', 'POST', { api: 'openai-completions', url: `${f.fake.baseUrl}/v1`, full_url: false, model: 'my-model', label: '', max_tokens: 4000, key: 'sk-test-abc123456789' });
    const id = added.json.brains.filter((b) => b.custom).at(-1)?.id ?? '';
    expect((await call(`/api/brain/${id}/label`, 'PUT', { label: '改名' })).status).toBe(400);
  });
});

describe('型号偏好', () => {
  const models = (r: BrainResponse, id = 'hermes') => (r.brains.find((b) => b.id === id) as BrainView).models;

  it('按 order 排，带 off、starred；order 里没有的排在后面保持原次序', async () => {
    const { call } = setup();
    await call('/api/brain/agents/hermes/connect', 'POST');
    expect(models((await call('/api/brain')).json).map((m) => m.id)).toEqual(['sonnet', 'opus']);
    const r = await call('/api/brain/hermes/models', 'PUT', { off: [], starred: ['opus'], order: ['opus'] });
    expect(models(r.json)).toMatchObject([{ id: 'opus', starred: true }, { id: 'sonnet' }]);
    expect(models(r.json)[1]).not.toHaveProperty('starred');
    const back = await call('/api/brain/hermes/models', 'PUT', { off: [], starred: [], order: [] });
    expect(models(back.json).map((m) => m.id)).toEqual(['sonnet', 'opus']);
    const off = await call('/api/brain/hermes/models', 'PUT', { off: ['opus'], starred: [], order: ['opus', 'sonnet'] });
    expect(models(off.json)).toMatchObject([{ id: 'opus', off: true }, { id: 'sonnet' }]);
  });

  it('全关不行；关掉正在当默认的，默认换成剩下的第一个，当大脑专门挑的被清掉；关掉的型号不能再选', async () => {
    const { call, view } = setup();
    await call('/api/brain/agents/hermes/connect', 'POST');
    expect(await call('/api/brain/hermes/models', 'PUT', { off: ['sonnet', 'opus'], starred: [], order: [] })).toMatchObject({ status: 400, json: { error: '至少留一个型号' } });

    await call('/api/brain/hermes/pick', 'PUT', { model: 'sonnet', effort: 'low' });
    await call('/api/brain/hermes/brain-pick', 'PUT', { model: 'sonnet', effort: null });
    const r = await call('/api/brain/hermes/models', 'PUT', { off: ['sonnet'], starred: [], order: [] });
    expect(r.status).toBe(200);
    expect(view(r.json, 'hermes').pick).toMatchObject({ model: 'opus' });
    expect(view(r.json, 'hermes')).not.toHaveProperty('brain_pick');
    expect(await call('/api/brain/hermes/pick', 'PUT', { model: 'sonnet', effort: null })).toMatchObject({ status: 409, json: { error: '这个型号关掉了' } });
    expect(await call('/api/brain/hermes/brain-pick', 'PUT', { model: 'sonnet', effort: null })).toMatchObject({ status: 409, json: { error: '这个型号关掉了' } });
    expect((await call('/api/brain/hermes/pick', 'PUT', { model: 'opus', effort: 'high' })).status).toBe(200);
  });
});

describe('断开', () => {
  it('停用、显示名、型号偏好跟着断开清掉，重连从头开始', async () => {
    const { f, call, view } = setup();
    await call('/api/brain/agents/hermes/connect', 'POST');
    await call('/api/brain/hermes/label', 'PUT', { label: '我的' });
    await call('/api/brain/hermes/models', 'PUT', { off: ['sonnet'], starred: ['opus'], order: ['opus', 'sonnet'] });
    await call('/api/brain/hermes/enabled', 'PUT', { on: false });

    expect((await call('/api/brain/agents/hermes', 'DELETE')).status).toBe(200);
    expect(getSetting(f.ledger, 'brain.off') ?? []).not.toContain('hermes');
    expect(getSetting(f.ledger, 'brain.labels')?.hermes).toBeUndefined();
    expect(getSetting(f.ledger, 'brain.models')?.hermes).toBeUndefined();

    const again = await call('/api/brain/agents/hermes/connect', 'POST');
    const v = view(again.json, 'hermes');
    expect(v).toMatchObject({ label: 'Hermes' });
    expect(v).not.toHaveProperty('off');
    expect(v.models.map((m) => m.id)).toEqual(['sonnet', 'opus']);
    expect(v.models.some((m) => m.off || m.starred)).toBe(false);
  });
});

describe('主人填的本机命令', () => {
  // 主人照 shell 的引号写；路径里有反斜杠的要引起来。
  const command = (setupBin: string, log = 'one') => [process.execPath, fakeAcp, `--log=${join(setupBin, `${log}.jsonl`)}`].map((w) => process.platform === 'win32' ? `'${w}'` : w).join(' ');

  it.runIf(process.platform === 'win32')('不带引号的 Windows 路径原样认出来', () => {
    expect(splitCommand('C:\\tools\\agent.exe --acp')).toEqual(['C:\\tools\\agent.exe', '--acp']);
    expect(splitCommand('"\\\\nas\\a b\\x.exe" --say=\\"hi\\" C:\\d\\')).toEqual(['\\\\nas\\a b\\x.exe', '--say="hi"', 'C:\\d\\']);
  });

  it('加上：acp- 开头的新 id 排最后，带原样命令和起法，自动成同名工人；缺名字、找不到命令都 400', async () => {
    const { f, bin, call, view, workers } = setup([]);
    expect(await call('/api/brain/agents', 'POST', { label: '', command: command(bin) })).toMatchObject({ status: 400, json: { error: '要填名字' } });
    expect(await call('/api/brain/agents', 'POST', { label: '甲', command: '/no/such/agent --acp' })).toMatchObject({ status: 400, json: { error: '找不到这个命令' } });
    expect(await call('/api/brain/agents', 'POST', { label: '甲', command: '' })).toMatchObject({ status: 400, json: { error: '找不到这个命令' } });
    expect(await call('/api/brain/agents', 'POST', { label: '甲', command: `'${process.execPath} --x` })).toMatchObject({ status: 400, json: { error: '找不到这个命令' } });
    expect(addedAgents(f.ledger.db)).toEqual([]);

    const typed = command(bin);
    const r = await call('/api/brain/agents', 'POST', { label: '我的 agent', command: typed });
    expect(r.status).toBe(200);
    const id = r.json.order.at(-1) ?? '';
    expect(id).toMatch(/^acp-[0-9a-f]{8}$/);
    const v = view(r.json, id);
    expect(v).toMatchObject({ label: '我的 agent', name: '我的 agent', agent: { command: typed }, runtime: { command: process.execPath, args: [fakeAcp, `--log=${join(bin, 'one.jsonl')}`] } });
    expect(v.models.map((m) => m.id)).toEqual(['sonnet', 'opus']);
    expect(workers()).toContain(id);
  });

  it('改命令和名字、删掉：改了按新命令重造；删掉后定义、工人和次序里都没有', async () => {
    const { f, bin, call, view, workers } = setup([]);
    const id = (await call('/api/brain/agents', 'POST', { label: '甲', command: command(bin) })).json.order.at(-1) ?? '';
    await call(`/api/brain/${id}/label`, 'PUT', { label: '临时名' });
    const second = command(bin, 'two');
    const put = await call(`/api/brain/agents/${id}`, 'PUT', { label: '乙', command: second });
    expect(put.status).toBe(200);
    expect(view(put.json, id)).toMatchObject({ label: '乙', name: '乙', agent: { command: second } });
    expect(addedAgents(f.ledger.db)).toMatchObject([{ id, label: '乙', typed: second }]);
    expect(await call(`/api/brain/agents/${id}`, 'PUT', { label: '', command: second })).toMatchObject({ status: 400 });
    expect(await call('/api/brain/agents/acp-00000000', 'PUT', { label: '乙', command: second })).toMatchObject({ status: 404 });

    const gone = await call(`/api/brain/agents/${id}`, 'DELETE');
    expect(gone.status).toBe(200);
    expect(gone.json.order).not.toContain(id);
    expect(gone.json.brains.map((b) => b.id)).not.toContain(id);
    expect(addedAgents(f.ledger.db)).toEqual([]);
    expect(agentOf(id)).toBeUndefined();
    expect(workers()).not.toContain(id);
  });
});

describe('splitCommand', () => {
  it('空白分词，单引号里原样', () => {
    expect(splitCommand('  a  b\tc ')).toEqual(['a', 'b', 'c']);
    expect(splitCommand("a 'b c\\d \"e\"' f")).toEqual(['a', 'b c\\d "e"', 'f']);
    expect(splitCommand("''")).toEqual(['']);
    expect(splitCommand('')).toEqual([]);
  });
  // Windows 上反斜杠是路径分隔符，规矩不同，见上面「不带引号的 Windows 路径」。
  const posix = it.skipIf(process.platform === 'win32');
  posix('双引号里只认 \\" \\\\ \\$ \\`，别的反斜杠留着', () => {
    expect(splitCommand('"a \\"b\\" \\\\ \\$ \\` \\n"')).toEqual(['a "b" \\ $ ` \\n']);
  });
  posix('引号外反斜杠转义下一个字；引号和普通字能连在一起', () => {
    expect(splitCommand('a\\ b c\\"d')).toEqual(['a b', 'c"d']);
    expect(splitCommand('--x="a b"\'c d\'')).toEqual(['--x=a bc d']);
  });
  it('引号没配对给 undefined', () => {
    expect(splitCommand('a "b')).toBeUndefined();
    expect(splitCommand("a 'b")).toBeUndefined();
    expect(splitCommand('a "b\\"')).toBeUndefined();
  });
});

describe('版本和账号', () => {
  it('Claude：--version 取版本，auth status 取邮箱和套餐', async () => {
    const dirs = mkdtempSync(join(tmpdir(), 'yuan-cli-'));
    const cli = fakeCommand(dirs, 'claude-cli', `case "$*" in
  *--version*) echo "2.1.7 (Claude Code)"; exit 0;;
  *"auth status"*) echo '{"loggedIn":true,"email":"banz@example.com","subscriptionType":"max"}'; exit 0;;
esac
exec "${process.execPath}" "${fakeClaude}" "$@"`);
    const { bin, call, view } = setup([], (id, f) => id === 'claude' ? new ClaudeCodeBrain({ dataDir: f.dataDir, db: f.ledger.db, env: { PATH: process.env.PATH, HOME: f.dataDir }, bin: [cli] }) : undefined);
    fakeCommand(bin, 'claude', '');
    await call('/api/brain/detect', 'POST');
    const r = await call('/api/brain/agents/claude/connect', 'POST');
    expect(r.status).toBe(200);
    expect(view(r.json, 'claude')).toMatchObject({ version: '2.1.7', account: { name: 'banz@example.com', plan: 'Max' } });
    expect(Number.isNaN(Date.parse(r.json.checked_at))).toBe(false);
    expect(new Date(r.json.checked_at).toISOString()).toBe(r.json.checked_at);
  });

  it('Codex：--version 取版本，login status 说用 ChatGPT 登录就带套餐名', async () => {
    const dirs = mkdtempSync(join(tmpdir(), 'yuan-cli-'));
    const cli = fakeCommand(dirs, 'codex-cli', `case "$*" in
  *--version*) echo "codex-cli 0.9.2"; exit 0;;
  *"login status"*) echo "Logged in using ChatGPT"; exit 0;;
esac
exec "${process.execPath}" "${fakeCodex}" "$@"`);
    const { bin, call, view } = setup([], (id, f) => id === 'codex' ? new CodexBrain({ dataDir: f.dataDir, db: f.ledger.db, env: { PATH: process.env.PATH, HOME: f.dataDir }, bin: [cli] }) : undefined);
    fakeCommand(bin, 'codex', '');
    await call('/api/brain/detect', 'POST');
    const r = await call('/api/brain/agents/codex/connect', 'POST');
    expect(r.status).toBe(200);
    expect(view(r.json, 'codex')).toMatchObject({ version: '0.9.2', account: { plan: 'ChatGPT' } });
    expect(view(r.json, 'codex').account).not.toHaveProperty('name');
  });
});
