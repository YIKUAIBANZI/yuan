// 工人工具档：白板（默认，九件固定工具、不读设置）/ 原生（读主人的全局设置，多技能和子 agent）。
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { Ledger } from '../src/ledger/db.ts';
import { workerProfile } from '../src/workers/profile.ts';
import { NATIVE_TOOLS, WORKER_TOOLS, validInit } from '../src/workers/acp-adapter.ts';
import { permissionPolicy, plainPermissionPolicy } from '../src/workers/permission-policy.ts';
import type { buildSandboxConfig } from '../src/workers/sandbox.ts';
import { fixture } from './m3-fixture.ts';
import { waitFor } from './helpers.ts';
import { platform } from '../src/platform/index.ts';

const cleanup: (() => void)[] = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });

it('工具档：没设过是白板；旧表里记着原生就按原生', () => {
  const d = mkdtempSync(join(tmpdir(), 'yuan-profile-'));
  const ledger = new Ledger(d);
  cleanup.push(() => { ledger.close(); rmSync(d, { recursive: true, force: true }); });
  expect(workerProfile(ledger, 'claude-code')).toBe('blank');
  ledger.db.prepare("INSERT INTO worker_profiles(worker, profile) VALUES ('claude-code','native')").run();
  expect(workerProfile(ledger, 'claude-code')).toBe('native');
  expect(workerProfile(ledger, 'other')).toBe('blank');
});

const init = (tools: string[]) => ({ type: 'system', subtype: 'init', permissionMode: 'default', tools, mcp_servers: [] });
it('init 核验：原生档认 11 件或少 WebFetch 的 10 件；多一件、少 Skill 都拒；白板档带 Task 照样拒', () => {
  expect(NATIVE_TOOLS).toHaveLength(11);
  expect(validInit(init(NATIVE_TOOLS), null, false, true)).toBe(true);
  expect(validInit(init(NATIVE_TOOLS.filter((t) => t !== 'WebFetch')), null, false, true)).toBe(true);
  expect(validInit(init([...NATIVE_TOOLS, 'Workflow']), null, false, true)).toBe(false);
  expect(validInit(init(NATIVE_TOOLS.filter((t) => t !== 'Skill')), null, false, true)).toBe(false);
  expect(validInit(init(WORKER_TOOLS), null, false, true)).toBe(false);
  expect(validInit(init(WORKER_TOOLS), null, false, false)).toBe(true);
  expect(validInit(init([...WORKER_TOOLS, 'Task']), null, false, false)).toBe(false);
  expect(validInit({ ...init([...NATIVE_TOOLS, 'mcp__yuan__x']), mcp_servers: [{ name: 'yuan' }] }, null, true, true)).toBe(true);
});

it.each(['Skill', 'Task', 'Agent'])('权限：%s 原生档放行，白板档按未知工具拒（两套策略都是）', (name) => {
  const request = { toolCall: { name, rawInput: { prompt: 'x' } } };
  const scope = { hands: { read: [], write: [] }, taskDir: '/tmp/t', tmp: '/tmp/x' } as unknown as Parameters<typeof plainPermissionPolicy>[1];
  const native = { read: ['/tmp/home/.claude/skills'] };
  expect(permissionPolicy(request, '/tmp/wt', [], 'sandbox', false, native)).toEqual({ allow: true, reason: '原生档的技能和子 agent' });
  expect(permissionPolicy(request, '/tmp/wt', [], 'sandbox')).toMatchObject({ allow: false, reason: '未知工具' });
  expect(plainPermissionPolicy(request, { ...scope, native })).toEqual({ allow: true, reason: '原生档的技能和子 agent' });
  expect(plainPermissionPolicy(request, scope)).toMatchObject({ allow: false, reason: '未知工具' });
});

// 临时目录当 home：技能、插件目录各放一个文件，旁边放设置和凭据，再放一条从技能目录指向凭据的软链。
function nativeHome() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-native-home-')));
  const skills = join(home, '.claude/skills'); const plugins = join(home, '.claude/plugins');
  mkdirSync(join(skills, 'demo'), { recursive: true }); mkdirSync(join(plugins, 'p'), { recursive: true });
  writeFileSync(join(skills, 'demo/SKILL.md'), '# demo'); writeFileSync(join(plugins, 'p/README.md'), '# p');
  writeFileSync(join(home, '.claude/settings.json'), '{}'); writeFileSync(join(home, '.claude/.credentials.json'), '{}');
  symlinkSync(join(home, '.claude/.credentials.json'), join(skills, 'demo/leak.json'));
  const wt = join(home, 'wt'); const taskDir = join(home, 'task'); const tmp = join(home, 'tmp');
  for (const dir of [wt, taskDir, tmp]) mkdirSync(dir);
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  return { home, skills, plugins, wt, native: { read: [skills, plugins] }, scope: { hands: { workspace: taskDir, read: [], write: [], denyRead: [], home }, taskDir, tmp } };
}
const call = (name: string, rawInput: Record<string, unknown>) => ({ toolCall: { name, rawInput } });
it.each(['repo', 'plain'] as const)('权限（%s）：原生档 Read/Glob/Grep 读技能和插件目录放行；设置、凭据、软链跑出去的、写进去的都拒；白板档读技能目录照旧拒', (mode) => {
  const h = nativeHome();
  const decide = (request: unknown, native = true) => mode === 'repo'
    ? permissionPolicy(request, h.wt, [], 'sandbox', false, native ? h.native : undefined)
    : plainPermissionPolicy(request, { ...h.scope, ...(native && { native: h.native }) });
  const allowed = { allow: true, reason: '原生档的技能和插件目录' };
  expect(decide(call('Read', { file_path: join(h.skills, 'demo/SKILL.md') }))).toEqual(allowed);
  expect(decide(call('Read', { file_path: join(h.plugins, 'p/README.md') }))).toEqual(allowed);
  expect(decide(call('Glob', { path: h.skills, pattern: '**/*.md' }))).toEqual(allowed);
  expect(decide(call('Grep', { path: h.plugins, pattern: 'p' }))).toEqual(allowed);
  expect(decide(call('Glob', { path: h.skills, pattern: '../*.json' })).allow).toBe(false);
  expect(decide(call('Read', { file_path: join(h.home, '.claude/settings.json') })).allow).toBe(false);
  expect(decide(call('Read', { file_path: join(h.home, '.claude/.credentials.json') })).allow).toBe(false);
  expect(decide(call('Read', { file_path: join(h.skills, '../.credentials.json') })).allow).toBe(false);
  expect(decide(call('Read', { file_path: join(h.skills, 'demo/leak.json') })).allow).toBe(false);
  expect(decide(call('Grep', { path: join(h.home, '.claude'), pattern: 'x' })).allow).toBe(false);
  expect(decide(call('Edit', { file_path: join(h.skills, 'demo/SKILL.md'), old_string: 'a', new_string: 'b' })).allow).toBe(false);
  expect(decide(call('Write', { file_path: join(h.skills, 'demo/new.md'), content: 'x' })).allow).toBe(false);
  expect(decide(call('Read', { file_path: join(h.skills, 'demo/SKILL.md') }), false).allow).toBe(false);
  expect(decide(call('Glob', { path: h.skills, pattern: '**/*.md' }), false).allow).toBe(false);
});

type SessionOptions = { settingSources: string[]; tools: string[]; sandbox: ReturnType<typeof buildSandboxConfig> };
const runTicket = async (native: boolean) => {
  const f = fixture('commit');
  if (native) f.ledger.db.prepare("INSERT INTO worker_profiles(worker, profile) VALUES ('fake','native')").run();
  await f.execute('start_assignment');
  await waitFor(() => !!f.ledger.db.prepare('SELECT ended_at FROM assignments WHERE ticket_id=? AND ended_at IS NOT NULL').get(f.ticket.id), 15000);
  const created = f.rows().find((r) => r.method === 'session/new')?.params as { _meta: { claudeCode: { options: SessionOptions } } };
  const prompt = f.rows().find((r) => r.method === 'session/prompt')?.params as { prompt: { text: string }[] };
  const kinds = (f.ledger.db.prepare('SELECT kind FROM worker_events WHERE assignment_id=?').all(f.latest().id) as { kind: string }[]).map((r) => r.kind);
  return { f, options: created._meta.claudeCode.options, prompt: prompt.prompt.map((p) => p.text).join(''), kinds };
};
it.skipIf(!platform.info.can.sandbox)('整条链：原生档读用户设置、11 件工具、init 核验过、票跑完，沙盒多读技能和插件目录', async () => {
  const { f, options, prompt, kinds } = await runTicket(true);
  expect(options.settingSources).toEqual(['user']);
  expect(options.tools).toEqual(NATIVE_TOOLS);
  expect(options.sandbox.filesystem.allowRead).toEqual(expect.arrayContaining([join(f.d, '.claude/skills'), join(f.d, '.claude/plugins')]));
  expect(kinds).toContain('init_verified'); expect(kinds).not.toContain('init_rejected');
  expect(prompt).toContain('以这张票的为准');
});
it.skipIf(!platform.info.can.sandbox)('整条链：白板档不读设置、9 件工具，沙盒不多读', async () => {
  const { f, options, prompt, kinds } = await runTicket(false);
  expect(options.settingSources).toEqual([]);
  expect(options.tools).toEqual(WORKER_TOOLS);
  expect(options.sandbox.filesystem.allowRead.some((p) => p.startsWith(join(f.d, '.claude')))).toBe(false);
  expect(kinds).toContain('init_verified');
  expect(prompt).not.toContain('Claude Code 全局规则');
});
