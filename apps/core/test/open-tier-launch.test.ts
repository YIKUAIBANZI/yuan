import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, delimiter } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { WorkerStart } from '@yuan/shared';
import { fixture } from './m3-fixture.ts';
import { present, waitFor } from './helpers.ts';
import { AcpAdapter } from '../src/workers/acp-adapter.ts';
import { codexCommand, codexInstall } from '../src/workers/codex.ts';
import { platform } from '../src/platform/index.ts';

// 默认档（开放档）的开工参数；同样的检查在 sandbox: true 时对照今天的沙盒档。
const fakeCodex = fileURLToPath(new URL('./fake-codex-agent.ts', import.meta.url));
afterEach(() => vi.unstubAllEnvs());
type F = ReturnType<typeof fixture>;
type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const lines = (file: string) => existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(s => JSON.parse(s) as Row) : [];
const assignmentsOf = (f: F, id: string) => f.ledger.db.prepare('SELECT * FROM assignments WHERE ticket_id=? ORDER BY rowid').all(id) as { id: string; status: string; error: string | null }[];
const eventsOf = (f: F, id: string) => f.ledger.db.prepare('SELECT kind,payload FROM worker_events WHERE assignment_id=? ORDER BY id').all(id) as { kind: string; payload: string }[];
const settled = (f: F, id: string) => () => { const a = assignmentsOf(f, id).at(-1); return !!a && !['queued', 'starting', 'running', 'stop_requested'].includes(a.status); };
async function run(f: F, id: string) {
  const e = present(f.effects().find(x => x.kind === 'start_assignment' && x.status === 'pending' && (JSON.parse(x.payload) as { ticketId?: string }).ticketId === id));
  await f.runner.execute(e); f.ledger.db.prepare("UPDATE effects SET status='done' WHERE id=?").run(e.id);
  await waitFor(settled(f, id), 15000);
}
function claude(scene: string, sandbox: boolean) {
  const f = fixture(scene); f.workers.sandbox = sandbox; return f;
}
function codex(sandbox: boolean) {
  const box: { f?: F } = {};
  const f = fixture('normal', (input: WorkerStart, adapter: AcpAdapter) => {
    if (input.adapter !== 'codex-acp') return adapter.start(input);
    const d = present(box.f).d;
    return new AcpAdapter({ env: { PATH: process.env.PATH, HOME: d }, command: { command: process.execPath, args: [fakeCodex, 'normal', join(d, 'codex.jsonl')] } }).start(input);
  });
  box.f = f; f.workers.sandbox = sandbox;
  vi.stubEnv('YUAN_TEST_TICKET_TMP_ROOT', f.d);
  f.workers.workers.codex = { adapter: 'codex-acp', executable: 'bundled' } as never;
  writeFileSync(join(f.d, 'config/workers.yaml'), JSON.stringify(f.workers));
  const t = f.tickets.dispatch('dispatch:codex', { title: 'codex task', goal: 'goal', repo: f.repo, worker: 'codex', threadId: 'thr-main', nodeId: 'mac', completion: [] });
  return { f, t, log: join(f.d, 'codex.jsonl') };
}

it('开放档 Claude：不带 sandbox，保留 default 权限回调走统一 PDP；垫片经 CLAUDE_ENV_FILE 进 shell，不在 PATH 里', async () => {
  const f = claude('normal', false);
  await run(f, f.ticket.id);
  const a = present(assignmentsOf(f, f.ticket.id)[0]);
  expect(a.status, a.error ?? '').toBe('completed');
  const rows = f.rows();
  const options = present(rows.find(r => r.kind === 'session_options')).options as Record<string, unknown>;
  expect(options).not.toHaveProperty('sandbox');
  expect(options.allowDangerouslySkipPermissions).toBe(false);
  expect(rows.find(r => r.method === 'session/set_mode')).toMatchObject({ params: { modeId: 'default' } });
  const env = (rows.find(r => r.kind === 'env') as { env: Record<string, string> }).env;
  expect(env.CLAUDE_ENV_FILE).toBe(join(f.d, 'run/shims.env'));
  expect(env.YUAN_FLOOR_LOG).toBeTruthy();
  // Windows 上 Claude 也靠 PATH 上的垫片。
  expect(env.PATH?.includes(join(f.d, 'run/shims'))).toBe(platform.shell.shimsClaude);
  expect(JSON.parse(present(eventsOf(f, a.id).find(e => e.kind === 'init_verified')).payload)).toMatchObject({ sandbox: false });
});

it('开放档：握手回的权限模式不是 default（例如 acceptEdits）就不开工', async () => {
  const f = claude('bad-mode', false);
  await run(f, f.ticket.id);
  const a = present(assignmentsOf(f, f.ticket.id)[0]);
  expect(a.status).toBe('failed');
});

it('沙盒档 Claude（sandbox: true）：带 sandbox 选项，不跳过权限确认，模式 default，不挂垫片', async () => {
  const f = claude('normal', true);
  await run(f, f.ticket.id);
  const a = present(assignmentsOf(f, f.ticket.id)[0]);
  expect(a.status, a.error ?? '').toBe('completed');
  const rows = f.rows();
  const options = present(rows.find(r => r.kind === 'session_options')).options as Record<string, unknown>;
  expect(options).toHaveProperty('sandbox');
  expect(options.allowDangerouslySkipPermissions).not.toBe(true);
  const env = (rows.find(r => r.kind === 'env') as { env: Record<string, string> }).env;
  expect(env.CLAUDE_ENV_FILE).toBeUndefined();
  expect(JSON.parse(present(eventsOf(f, a.id).find(e => e.kind === 'init_verified')).payload)).toMatchObject({ sandbox: true });
});

it('开放档 Codex：保留 read-only 回调模式走统一 PDP，垫片目录排在 PATH 最前，不套 srt', async () => {
  const { f, t, log } = codex(false);
  await run(f, t.id);
  const a = present(assignmentsOf(f, t.id)[0]);
  expect(a.status, a.error ?? '').toBe('completed');
  const env = (lines(log).find(r => r.kind === 'env') as { env: Record<string, string> }).env;
  expect(env.INITIAL_AGENT_MODE).toBe('read-only');
  expect(env.PATH?.startsWith(join(f.d, 'run/shims') + delimiter)).toBe(true);
  expect(env.YUAN_FLOOR_LOG).toBeTruthy();
  expect(lines(log).filter(r => r.method === 'session/set_config_option').map(r => r.params)).toEqual([expect.objectContaining({ configId: 'mode', value: 'read-only' })]);
  expect(JSON.parse(present(eventsOf(f, a.id).find(e => e.kind === 'init_verified')).payload)).toMatchObject({ mode: 'read-only', sandbox: false });
  const install = codexInstall();
  expect(codexCommand(null, install).args).toEqual([install.entry]);
});

it('沙盒档 Codex（sandbox: true）：只读模式，PATH 不带垫片', async () => {
  const { f, t, log } = codex(true);
  await run(f, t.id);
  const a = present(assignmentsOf(f, t.id)[0]);
  expect(a.status, a.error ?? '').toBe('completed');
  const env = (lines(log).find(r => r.kind === 'env') as { env: Record<string, string> }).env;
  expect(env.INITIAL_AGENT_MODE).toBe('read-only');
  expect(env.PATH).not.toContain(join(f.d, 'run/shims'));
  expect(JSON.parse(present(eventsOf(f, a.id).find(e => e.kind === 'init_verified')).payload)).toMatchObject({ mode: 'read-only', sandbox: true });
});

const promptOf = (rows: Row[]) => (present(rows.find(r => r.method === 'session/prompt')).params.prompt as { text: string }[]).map(p => p.text).join('\n');

it('开放档的开工说明：不提沙盒、packed-refs.lock、连不出去，说明推送等动作会被当场拦下', async () => {
  const f = claude('normal', false);
  await run(f, f.ticket.id);
  const text = promptOf(f.rows());
  for (const word of ['沙盒', 'packed-refs.lock', '连不出去']) expect(text).not.toContain(word);
  expect(text).toContain('推送');
  expect(text).toContain('当场拦下');
});

it('沙盒档的开工说明照旧：说明 Bash 在沙盒里、packed-refs.lock 是假报错', async () => {
  const f = claude('normal', true);
  await run(f, f.ticket.id);
  const text = promptOf(f.rows());
  expect(text).toContain('沙盒');
  expect(text).toContain('packed-refs.lock');
  expect(text).not.toContain('当场拦下');
});

it('开放档的仓库任务不再被「开工前先读」「每条命令单独执行」绑着；沙盒档还有', async () => {
  const open = claude('normal', false); await run(open, open.ticket.id);
  const sandboxed = claude('normal', true); await run(sandboxed, sandboxed.ticket.id);
  const o = promptOf(open.rows()); const s = promptOf(sandboxed.rows());
  for (const word of ['每条命令单独执行', '开工前先读']) { expect(o).not.toContain(word); expect(s).toContain(word); }
});
