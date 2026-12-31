import { ticketTmpPath } from '../src/workers/sandbox.ts';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as fs from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Effect, WorkerStart } from '@yuan/shared';
import { AcpAdapter, WorkerSafetyError } from '../src/workers/acp-adapter.ts';
import { git, ensureWorktree } from '../src/workers/worktree.ts';
import { permissionPolicy } from '../src/workers/permission-policy.ts';
import { WorkerRunner } from '../src/workers/runner.ts';
import { Ledger } from '../src/ledger/db.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { initDataDir } from '../src/init.ts';
import { loadWorkers } from '../src/workers/registry.ts';
import { jsonLines, present, shortTmp, waitFor } from './helpers.ts';
import { platform } from '../src/platform/index.ts';
import { slashed } from '../src/platform/paths.ts';
vi.mock('node:fs', { spy: true });
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); });
function temp() { const d = mkdtempSync(join(tmpdir(), 'yuan-sandbox-')); cleanups.push(() => rmSync(d, { recursive: true, force: true })); return realpathSync(d); }
function repoAt(d: string) { const repo = join(d, 'repo'); mkdirSync(repo); git(repo, ['init']); git(repo, ['-c','user.name=Fake','-c','user.email=fake@localhost','commit','--allow-empty','-m','base']); return repo; }
function ticketTmp(id: string) { const path = ticketTmpPath(id); cleanups.push(() => rmSync(path, { recursive: true, force: true })); return path; }
const identity = { name: 'Sandbox Worker', email: 'sandbox@localhost' };
it.skipIf(platform.info.os === 'windows')('copies every sandbox field from the proven rules, filters own ref and converts only srt fields', async () => {
  const { buildSandboxConfig, srtSettings, workerEnvironment } = await import('../src/workers/sandbox.ts');
  const common = '/repos/main/.git'; const admin = join(common, 'worktrees/actual-admin'); const tmp = '/private/tmp/yuan-12345678'; const c = (s: string) => join(common, s);
  const expected = {
    enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: false, allowUnsandboxedCommands: false, excludedCommands: [],
    network: { allowedDomains: ['registry.npmjs.org','pypi.org','files.pythonhosted.org'], strictAllowlist: true, allowLocalBinding: false },
    filesystem: {
      denyRead: ['/home/banz','/tmp','/private/tmp','/private/var/folders','/Volumes','/Library/Keychains','/external/data','/home/banz/yuan-eval/heldout'],
      allowRead: ['/external/data/worktrees/ticket',tmp,c('objects'),c('refs'),c('packed-refs'),c('HEAD'),c('config'),c('info'),c('logs'),admin],
      allowWrite: ['/external/data/worktrees/ticket',tmp],
      denyWrite: ['/tmp/claude','/private/tmp/claude',join(tmp,'xdg-config/git/ignore'),c('refs/heads/main'),c('refs/heads/main.lock'),c('refs/tags'),c('packed-refs'),c('packed-refs.lock'),c('packed-refs.new'),c('HEAD'),c('HEAD.lock'),join(admin,'gitdir'),join(admin,'commondir'),join(admin,'config.worktree'),c('worktrees/other')],
    },
  };
  const config = buildSandboxConfig({ home: '/home/banz', dataDir: '/external/data', worktree: '/external/data/worktrees/ticket', tmp, branch: 'yuan/own', common, admin, refs: ['refs/heads/main','refs/heads/yuan/own'], otherWorktrees: ['other'] });
  expect(config).toEqual(expected);
  expect(config.allowUnsandboxedCommands).toBe(false); expect(config.autoAllowBashIfSandboxed).toBe(false); expect(config.failIfUnavailable).toBe(true); expect(config.excludedCommands).toEqual([]); expect(config.network.allowLocalBinding).toBe(false); expect(config.network.strictAllowlist).toBe(true);
  expect(srtSettings(config)).toEqual({ network: { deniedDomains: [], ...expected.network }, filesystem: expected.filesystem });
  expect(workerEnvironment(tmp, identity)).toEqual({
    TMPDIR: tmp, CLAUDE_CODE_TMPDIR: tmp, GIT_AUTHOR_NAME: identity.name, GIT_AUTHOR_EMAIL: identity.email, GIT_COMMITTER_NAME: identity.name, GIT_COMMITTER_EMAIL: identity.email,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'gc.auto', GIT_CONFIG_VALUE_0: '0',
    XDG_CONFIG_HOME: join(tmp,'xdg-config'), XDG_CACHE_HOME: join(tmp,'xdg-cache'), XDG_DATA_HOME: join(tmp,'xdg-data'), XDG_STATE_HOME: join(tmp,'xdg-state'),
    COREPACK_HOME: join(tmp,'corepack'), PNPM_HOME: join(tmp,'pnpm-home'), npm_config_cache: join(tmp,'npm-cache'), npm_config_store_dir: join(tmp,'pnpm-store'), pnpm_config_store_dir: join(tmp,'pnpm-store'), npm_config_userconfig: join(tmp,'npmrc'),
    PIP_CACHE_DIR: join(tmp,'pip-cache'), PIP_CONFIG_FILE: '/dev/null', PIP_USE_DEPRECATED: 'legacy-certs', npm_config_devdir: join(tmp,'node-gyp'),
    ...(existsSync(join(dirname(dirname(realpathSync(process.execPath))),'include/node/node.h')) && { npm_config_nodedir: dirname(dirname(realpathSync(process.execPath))) }),
  });
});
it('ticket tmp uses last eight lowercase characters, mode 700, realpath and precreated cache dirs', async () => {
  const { prepareTicketTmp } = await import('../src/workers/sandbox.ts'); const id = `tkt-${basename(temp()).slice(-8).toUpperCase()}`; const path = ticketTmp(id);
  const tmp = prepareTicketTmp(id); expect(tmp).toBe(realpathSync(path)); expect(platform.files.sealed(lstatSync(path), 0o700)).toBe(true); expect(prepareTicketTmp(id)).toBe(tmp);
  for (const sub of ['xdg-config','xdg-cache','xdg-data','xdg-state','pip-cache']) expect(lstatSync(join(tmp,sub)).isDirectory()).toBe(true);
});
describe('第 42 条：本票 git ignore 由 core 预写', () => {
  const fresh = async () => { const m = await import('../src/workers/sandbox.ts'); const id = `tkt-${basename(temp()).slice(-8).toUpperCase()}`; ticketTmp(id); const tmp = m.prepareTicketTmp(id); return { ...m, id, tmp, file: m.workerGitIgnore(tmp) }; };
  it('writes exactly the one line, mode 444, and is idempotent', async () => {
    const { file, id, tmp, prepareTicketTmp, CC_WRITES_IGNORE } = await fresh();
    expect(CC_WRITES_IGNORE).toBe('**/.claude/.cc-writes/\n'); expect(readFileSync(file,'utf8')).toBe(CC_WRITES_IGNORE); expect(platform.files.sealed(lstatSync(file), 0o444)).toBe(true);
    const before = lstatSync(file).mtimeMs; expect(prepareTicketTmp(id)).toBe(tmp); expect(lstatSync(file).mtimeMs).toBe(before);
  });
  const tampered = async (kind: string) => {
    const { file, id, tmp, prepareTicketTmp, CC_WRITES_IGNORE } = await fresh(); const outside = join(temp(),'outside'); writeFileSync(outside,'x\n');
    if (kind === 'content') { chmodSync(file,0o644); writeFileSync(file,'evil\n'); chmodSync(file,0o444); }
    if (kind === 'mode') chmodSync(file,0o644);
    if (kind === 'symlink') { rmSync(file); symlinkSync(outside,file); }
    if (kind === 'hardlink') linkSync(file,join(tmp,'hl'));
    prepareTicketTmp(id);
    expect(lstatSync(file).isFile()).toBe(true); expect(lstatSync(file).nlink).toBe(1); expect(readFileSync(file,'utf8')).toBe(CC_WRITES_IGNORE); expect(platform.files.sealed(lstatSync(file), 0o444)).toBe(true); expect(readFileSync(outside,'utf8')).toBe('x\n');
  };
  it.each(['content','symlink','hardlink'])('rewrites a tampered file on the next prepare: %s', tampered);
  it.skipIf(platform.info.os === 'windows')('rewrites a tampered file on the next prepare: mode', () => tampered('mode'));
  it.each(['file-is-dir','git-is-symlink','xdg-is-symlink'])('refuses to start: %s', async (kind) => {
    const { file, id, tmp, prepareTicketTmp } = await fresh(); const outside = temp();
    rmSync(join(tmp,'xdg-config'),{ recursive: true });
    if (kind === 'file-is-dir') mkdirSync(file,{ recursive: true });
    if (kind === 'git-is-symlink') { mkdirSync(join(tmp,'xdg-config')); symlinkSync(outside,join(tmp,'xdg-config/git')); }
    if (kind === 'xdg-is-symlink') symlinkSync(outside,join(tmp,'xdg-config'));
    expect(() => prepareTicketTmp(id)).toThrow(WorkerSafetyError); expect(readdirSync(outside)).toEqual([]);
  });
  it('worker tools cannot reach the file or .cc-writes through permission policy', async () => {
    const { file } = await fresh(); const cwd = temp();
    for (const name of ['Write','Edit']) for (const file_path of [file,join(cwd,'.claude/.cc-writes/x')]) expect(permissionPolicy({ toolCall: { name, rawInput: { file_path } } },cwd,[],'sandbox').allow).toBe(false);
  });
});
const unsafeTmp = async (kind: string) => {
  const { prepareTicketTmp } = await import('../src/workers/sandbox.ts'); const d = temp(); const id = `tkt-${basename(d).slice(-8)}`; const path = ticketTmp(id);
  if (kind === 'mode') { mkdirSync(path, { mode: 0o755 }); chmodSync(path, 0o755); }
  else symlinkSync(d,path);
  expect(() => prepareTicketTmp(id)).toThrow(WorkerSafetyError);
};
it('rejects unsafe ticket tmp: symlink', () => unsafeTmp('symlink'));
it.skipIf(platform.info.os === 'windows')('rejects unsafe ticket tmp: mode', () => unsafeTmp('mode'));
// 第27条①：工人沙盒里票目录嵌在 TMPDIR 下，长度检查不生效；沙盒外的 pnpm check 仍跑这条。
it.skipIf(process.env.YUAN_TEST_TICKET_TMP_ROOT || platform.info.os === 'windows')('rejects a canonical TMPDIR whose Claude Code socket path exceeds 44 bytes', async () => {
  const { prepareTicketTmp } = await import('../src/workers/sandbox.ts'); const id = `tkt-${basename(temp()).slice(-8)}`; ticketTmp(id);
  const mock = vi.mocked(fs.realpathSync).mockReturnValueOnce('/private/tmp/' + 'long'.repeat(20));
  try { expect(() => prepareTicketTmp(id)).toThrow('TMPDIR 太长'); } finally { mock.mockRestore(); }
});
it('git layout reads the actual admin name and rejects forged backlinks and foreign admin dirs', async () => {
  const { gitLayout, resolveSandbox } = await import('../src/workers/sandbox.ts'); const d = temp(); const repo = repoAt(d); const w = ensureWorktree(d,'ticket-with-admin-name','test',repo); const layout = gitLayout(repo,w.cwd);
  expect(layout.common).toBe(realpathSync(join(repo,'.git'))); expect(layout.admin).toBe(join(layout.common,'worktrees',basename(w.cwd)));
  const tmp = temp(); const first = resolveSandbox({ repo, worktree: w.cwd, tmp, branch: w.branch, home: homedir(), dataDir: d });
  git(repo,['branch','new-ref']); const other = ensureWorktree(d,'other-ticket','other',repo);
  const second = resolveSandbox({ repo, worktree: w.cwd, tmp, branch: w.branch, home: homedir(), dataDir: d });
  expect(first.filesystem.denyWrite).not.toContain(join(layout.common,'refs/heads/new-ref')); expect(second.filesystem.denyWrite).toContain(join(layout.common,'refs/heads/new-ref')); expect(second.filesystem.denyWrite).toContain(gitLayout(repo,other.cwd).admin);
  writeFileSync(join(layout.admin,'gitdir'),join(repo,'.git')); expect(() => gitLayout(repo,w.cwd)).toThrow(WorkerSafetyError);
  // Windows 上 git 把这个文件设成隐藏的，原地覆盖写会被拒。
  rmSync(join(w.cwd,'.git')); writeFileSync(join(w.cwd,'.git'),`gitdir: ${join(repo,'.git')}\n`); expect(() => gitLayout(repo,w.cwd)).toThrow(WorkerSafetyError);
});
it('snapshots refs and worktree HEADs, reports additions/deletions/notes but ignores own branch and worktree', async () => {
  const { snapshotRefs, refsDrift } = await import('../src/workers/refs-snapshot.ts'); const d = temp(); const repo = repoAt(d); const w = ensureWorktree(d,'own-ticket','test',repo); git(repo,['branch','deleted']); const before = snapshotRefs(repo); const head = git(repo,['rev-parse','HEAD']);
  expect(before.refs['refs/heads/deleted']).toBe(head); expect(before.worktrees[w.cwd]).toBe(head);
  git(repo,['branch','created']); git(repo,['branch','-D','deleted']); git(repo,['update-ref','refs/notes/test',head]);
  git(w.cwd,['-c','user.name=Fake','-c','user.email=fake@localhost','commit','--allow-empty','-m','own']);
  const changes = refsDrift(before,snapshotRefs(repo),w.branch,w.cwd);
  expect(changes).toEqual([{ name: 'refs/heads/created', before: null, after: head },{ name: 'refs/heads/deleted', before: head, after: null },{ name: 'refs/notes/test', before: null, after: head }]);
  const after = snapshotRefs(repo); expect(refsDrift(after,{ refs: { ...after.refs, 'refs/heads/created': 'new' }, worktrees: { ...after.worktrees, [repo]: 'new' } },w.branch,w.cwd)).toEqual([{ name: 'refs/heads/created', before: head, after: 'new' },{ name: repo, before: head, after: 'new' }]);
});
it('strict tier: dependency command arguments stay within their explicit allowlists and path checks', () => {
  const cwd = temp(); initDataDir(cwd); const allow = loadWorkers(join(cwd,'config/workers.yaml')).bash_allow;
  const decide = (command: string) => permissionPolicy({ toolCall: { name: 'Bash', rawInput: { command } } },cwd,allow,'strict').allow;
  for (const cmd of ['pnpm install','pnpm install --frozen-lockfile','npm ci','python3 -m venv .venv','.venv/bin/pip install -q -r requirements.txt','.venv/bin/pip install requests','.venv/bin/pytest -q test_a.py']) expect(decide(cmd),cmd).toBe(true);
  for (const cmd of ['pnpm install --ignore-workspace-root-check','pnpm install foo','npm ci --ignore-scripts','npm ci foo','npm ci --','python3 -m venv ../outside','python3 -m venv --system-site-packages .venv','.venv/bin/pip install --trusted-host evil',' .venv/bin/pip install -r ../secret','.venv/bin/pip install -r','.venv/bin/pytest -p evil','.venv/bin/pytest ../outside']) expect(decide(cmd),cmd).toBe(false);
});
function fixture() {
  const d = temp(); initDataDir(d); const repo = repoAt(d); const ledger = new Ledger(d); const tickets = new Tickets(ledger); const workers = loadWorkers(join(d,'config/workers.yaml')); workers.sandbox = true; workers.workers['claude-code'] = { adapter: 'claude-agent-acp', executable: process.execPath };
  const inputs: WorkerStart[] = []; const logs: string[] = [];
  const runner = new WorkerRunner({ ledger, dataDir: d, workers, env: { HOME: d, PATH: process.env.PATH, ANTHROPIC_API_KEY: 'fake-only' }, identity, adapter: { start: async (input) => {
    expect(ledger.db.prepare("SELECT count(*) AS n FROM worker_events WHERE kind='refs_snapshot'").get()).toEqual({ n: inputs.length + 1 });
    inputs.push(input); const log = join(d,`rpc-${logs.length}.jsonl`); logs.push(log); return new AcpAdapter({ env: { PATH: process.env.PATH, HOME: d, ANTHROPIC_API_KEY: 'fake-only' }, command: { command: process.execPath, args: [fileURLToPath(new URL('./fake-acp-agent.ts', import.meta.url)),'normal',log] } }).start(input);
  } }, emit: () => {}, wakeRouter: () => {}, wakeEffects: () => {} });
  cleanups.push(async () => { await runner.close(); ledger.close(); });
  const ticket = tickets.dispatch('dispatch:sandbox', { completion: [], title: 'sandbox', goal: 'test', repo, worker: 'claude-code', threadId: 'thr-main', nodeId: 'mac' }); ticketTmp(ticket.id);
  return { d,repo,ledger,tickets,workers,runner,ticket,inputs,logs };
}
it('runner new/resume recomputes sandbox, records prework snapshots, passes tmp/identity and no API keys to FakeAcpAgent', async () => {
  const { resolveSandbox, prepareTicketTmp } = await import('../src/workers/sandbox.ts'); const f = fixture();
  for (const resume of [false,true]) {
    let a = present(f.tickets.latest(f.ticket.id));
    if (resume) { f.ledger.db.prepare("UPDATE assignments SET status='unknown' WHERE id=?").run(a.id); const { recoverAssignment } = await import('../src/ledger/reconcile.ts'); recoverAssignment(f.tickets,a.id,f.runner.report); a = present(f.tickets.latest(f.ticket.id)); git(f.repo,['branch','after-first']); }
    const tmp = prepareTicketTmp(f.ticket.id);
    const e = f.ledger.db.prepare('SELECT * FROM effects ORDER BY rowid DESC LIMIT 1').get() as Effect; await f.runner.execute(e); await waitFor(() => f.tickets.assignment(a.id).status === 'completed');
    const input = present(f.inputs.at(-1)); const env = jsonLines(present(f.logs.at(-1)))[0]?.env as Record<string,string>; const params = jsonLines(present(f.logs.at(-1))).find((r) => r.method === (resume ? 'session/resume' : 'session/new'))?.params as { _meta: { claudeCode: { options: { sandbox: unknown } } } };
    const expected = resolveSandbox({ repo: f.repo, worktree: input.cwd, tmp, branch: present(f.tickets.session(a.session_id).branch), home: f.d, dataDir: f.d });
    expect(input.sandbox).toEqual(expected); expect(params._meta.claudeCode.options.sandbox).toEqual(expected); expect(env.TMPDIR).toBe(input.env.TMPDIR); expect(env.GIT_AUTHOR_NAME).toBe(identity.name); expect(env.GIT_AUTHOR_EMAIL).toBe(identity.email); expect(env.GIT_COMMITTER_NAME).toBe(identity.name); expect(env.GIT_COMMITTER_EMAIL).toBe(identity.email); expect(Object.keys(env).filter((k) => /API.?KEY/i.test(k))).toEqual([]);
    expect(input.prompt).toContain('Bash 在沙盒里，只能写 worktree 和 $TMPDIR，网络只放行包仓库；被拒就如实汇报，不要绕过。');
    const row = f.ledger.db.prepare("SELECT payload FROM worker_events WHERE assignment_id=? AND kind='refs_snapshot'").get(a.id) as { payload: string }; expect(JSON.parse(row.payload)).toEqual(expect.objectContaining({ refs: expect.any(Object), worktrees: expect.any(Object) }));
  }
});
it.each([['放开档用主人本机那份', false], ['沙盒档仍在票目录里', true]] as const)('依赖缓存：%s', async (_name, sandbox) => {
  const f = fixture(); f.workers.sandbox = sandbox;
  await f.runner.execute(f.ledger.db.prepare('SELECT * FROM effects').get() as Effect);
  const env = present(f.inputs[0]).env; const tmp = present(env.TMPDIR);
  // pnpm 10 认前一个，11 起只认后一个。
  for (const key of ['npm_config_store_dir', 'pnpm_config_store_dir'] as const) expect(env[key]).toBe(sandbox ? join(tmp, 'pnpm-store') : platform.files.packageDirs(f.d).pnpm);
  expect(env.COREPACK_HOME).toBe(sandbox ? join(tmp, 'corepack') : platform.files.packageDirs(f.d).corepack);
  await waitFor(() => f.tickets.latest(f.ticket.id)?.status === 'completed');
});
it.skipIf(platform.info.os === 'windows')('unsafe tmp fails assignment before adapter spawn', async () => {
  const f = fixture(); const path = ticketTmp(f.ticket.id); mkdirSync(path,{ mode: 0o755 }); chmodSync(path,0o755); await f.runner.execute(f.ledger.db.prepare('SELECT * FROM effects').get() as Effect);
  expect(f.inputs).toHaveLength(0); expect(f.tickets.latest(f.ticket.id)?.status).toBe('failed');
});
it('real nested repository fsmonitor executes without hardening, but none of report git commands execute it', () => {
  const f = fixture(); const w = ensureWorktree(f.d,f.ticket.id,'sandbox',f.repo); const nested = join(w.cwd,'nested'); mkdirSync(nested); git(nested,['init']); writeFileSync(join(nested,'tracked'),'base'); git(nested,['add','tracked']); git(nested,['-c','user.name=Fake','-c','user.email=fake@localhost','commit','-m','nested']); git(w.cwd,['add','nested']); git(w.cwd,['-c','user.name=Fake','-c','user.email=fake@localhost','commit','-m','nested gitlink']);
  const marker = join(f.d,'fsmonitor-ran'); const script = join(nested,'monitor.sh'); writeFileSync(script,`#!/bin/sh\nprintf hit > '${slashed(marker)}'\nprintf '\\0'\n`,{ mode: 0o700 }); git(nested,['config','core.fsmonitor',slashed(script)]); writeFileSync(join(nested,'tracked'),'changed');
  const args = ['diff','--no-ext-diff','--no-textconv','--stat',w.baseline,'--'];
  execFileSync('git',args,{ cwd: w.cwd, env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } }); expect(existsSync(marker)).toBe(true); rmSync(marker);
  const a = present(f.tickets.latest(f.ticket.id)); f.ledger.db.prepare('UPDATE sessions SET cwd=?,branch=?,baseline=? WHERE id=?').run(w.cwd,w.branch,w.baseline,a.session_id); f.runner.report(a.id,'test'); expect(existsSync(marker)).toBe(false); expect(f.ledger.pending()[0]?.body).not.toContain('git 事实读取失败');
  git(nested,['status','--porcelain']); expect(existsSync(marker)).toBe(false);
});
async function srtFixture() {
  const { buildSandboxConfig, srtSettings } = await import('../src/workers/sandbox.ts'); const { runSandboxedTest } = await import('../src/workers/srt.ts');
  const d = temp(); const cwd = join(d,'worktree'); mkdirSync(cwd); const tmp = shortTmp(); cleanups.push(() => rmSync(tmp, { recursive: true, force: true })); const dataDir = join(d,'data'); mkdirSync(dataDir);
  const config = buildSandboxConfig({ home: homedir(), dataDir, worktree: cwd, tmp, branch: 'own', common: join(d,'.git'), admin: join(d,'.git/worktrees/own'), refs: [], otherWorktrees: [] });
  return { runSandboxedTest, cwd, dataDir, settings: srtSettings(config), env: { PATH: process.env.PATH ?? '', HOME: homedir(), TMPDIR: tmp }, ticketId: 'test-ticket', timeoutMs: 10000 };
}
it.skipIf(process.platform !== 'darwin').each([[0,'pass'],[7,'fail']] as const)('real srt exit %s gives %s', async (code,result) => {
  const f = await srtFixture(); const r = await f.runSandboxedTest({ ...f, command: `exit ${code}` }); expect(r.result,r.outputTail).toBe(result); expect(r.exitCode).toBe(code);
  expect(lstatSync(join(f.dataDir,'sandbox')).mode & 0o7777).toBe(0o700); expect(lstatSync(join(f.dataDir,'sandbox/test-ticket.json')).mode & 0o7777).toBe(0o600);
});
it.skipIf(process.platform !== 'darwin')('invalid srt settings fail preflight and never execute the test command', async () => {
  const f = await srtFixture(); const marker = join(f.cwd,'must-not-run'); const { deniedDomains: _denied, ...network } = f.settings.network; void _denied;
  const r = await f.runSandboxedTest({ ...f, settings: { ...f.settings, network }, command: `touch '${marker}'` }); expect(r.result).toBe('sandbox_error'); expect(r.outputTail).toContain('deniedDomains'); expect(existsSync(marker)).toBe(false);
  expect(lstatSync(join(f.dataDir,'sandbox')).mode & 0o7777).toBe(0o700); expect(lstatSync(join(f.dataDir,'sandbox/test-ticket.json')).mode & 0o7777).toBe(0o600);
});
it.skipIf(process.platform !== 'darwin')('real srt timeout kills the whole child process group including TERM-ignoring descendants', async () => {
  const f = await srtFixture(); const pidFile = join(f.cwd,'child.pid');
  const r = await f.runSandboxedTest({ ...f, timeoutMs: 2500, command: `trap '' TERM; sh -c 'trap "" TERM; echo $$ > "${pidFile}"; while :; do sleep 1; done' & wait` });
  expect(r.result,r.outputTail).toBe('timeout'); const pid = Number(readFileSync(pidFile,'utf8')); await waitFor(() => { try { process.kill(pid,0); return false; } catch { return true; } });
});
it.skipIf(process.platform !== 'darwin')('real srt retains only the last 8KB by bytes without blocking the event loop', async () => {
  const f = await srtFixture(); let ticks = 0; const timer = setInterval(() => ticks++,10);
  try { const r = await f.runSandboxedTest({ ...f, command: `python3 -c 'import time; print("中" * 20000); time.sleep(0.2); print("TAIL")'` }); expect(r.result,r.outputTail).toBe('pass'); expect(Buffer.byteLength(r.outputTail)).toBeLessThanOrEqual(8192); expect(r.outputTail).toContain('TAIL'); expect(ticks).toBeGreaterThan(0); }
  finally { clearInterval(timer); }
});

// 尚未实现的导出用断言取得，让回归按行为失败，不阻断整个文件编译。
async function tmpRemoval() {
  return await import('../src/workers/sandbox.ts') as typeof import('../src/workers/sandbox.ts') & { removeTicketTmp: (id: string) => void };
}
function tmpReleaseFixture() {
  const d = temp(); const ledger = new Ledger(d); const tickets = new Tickets(ledger);
  cleanups.push(() => ledger.close());
  const ticket = tickets.dispatch('dispatch:tmp-release',{ title: 'tmp', goal: 'cleanup', repo: d, worker: 'fake', threadId: 'thr-main', nodeId: 'mac', completion: [] });
  const path = ticketTmp(ticket.id);
  ledger.db.prepare("UPDATE tickets SET status='ended',outcome='done' WHERE id=?").run(ticket.id);
  ledger.db.prepare("UPDATE assignments SET status='completed' WHERE ticket_id=?").run(ticket.id);
  const release = () => (tickets as Tickets & { releaseTmp: (id: string) => void }).releaseTmp(ticket.id);
  const failures = () => ledger.db.prepare("SELECT assignment_id,payload FROM worker_events WHERE kind='tmp_cleanup_failed' ORDER BY id").all() as { assignment_id: string; payload: string }[];
  return { ledger,tickets,ticket,path,release,failures };
}
it('B11 replaced tmp symlink preserves target/content and outcome and records tmp_cleanup_failed', async () => {
  const { prepareTicketTmp } = await import('../src/workers/sandbox.ts'); const f = tmpReleaseFixture(); prepareTicketTmp(f.ticket.id);
  const target = temp(); const marker = join(target,'valuable'); writeFileSync(marker,'keep target'); rmSync(f.path,{ recursive: true }); symlinkSync(target,f.path);
  expect(() => f.release()).not.toThrow(); await new Promise<void>((resolve) => queueMicrotask(resolve));
  expect.soft(lstatSync(f.path).isSymbolicLink()).toBe(true); expect.soft(readFileSync(marker,'utf8')).toBe('keep target'); expect.soft(f.tickets.get(f.ticket.id)).toMatchObject({ status: 'ended', outcome: 'done' });
  expect(f.failures()).toEqual([{ assignment_id: f.tickets.latest(f.ticket.id)?.id, payload: expect.any(String) }]); expect(JSON.parse(present(f.failures()[0]).payload)).toEqual({ reason: expect.any(String) });
});
it('B12 removing tmp never follows an internal symlink to an external file', async () => {
  const { prepareTicketTmp, removeTicketTmp } = await tmpRemoval(); const f = tmpReleaseFixture(); prepareTicketTmp(f.ticket.id);
  const target = join(temp(),'external'); writeFileSync(target,'keep external'); symlinkSync(target,join(f.path,'link'));
  expect(() => removeTicketTmp(f.ticket.id)).not.toThrow(); expect(readFileSync(target,'utf8')).toBe('keep external'); expect(existsSync(f.path)).toBe(false);
});
it('B14 same lowercase suffix on a non-ended ticket blocks cleanup until both ended', async () => {
  const { prepareTicketTmp } = await import('../src/workers/sandbox.ts'); const f = tmpReleaseFixture(); prepareTicketTmp(f.ticket.id); const marker = join(f.path,'shared'); writeFileSync(marker,'keep');
  const other = `other-${f.ticket.id.slice(-8).toUpperCase()}`;
  f.ledger.db.prepare('INSERT INTO tickets (id,title,goal,status,mandate,created_at,updated_at) VALUES (?,?,?,?,?,?,?)').run(other,'collision','goal','waiting_user',f.ticket.mandate,'now','now');
  expect(other).not.toBe(f.ticket.id); expect(other.slice(-8).toLowerCase()).toBe(f.ticket.id.slice(-8).toLowerCase());
  expect(() => f.release()).not.toThrow(); await new Promise<void>((resolve) => queueMicrotask(resolve)); expect(readFileSync(marker,'utf8')).toBe('keep'); expect(f.failures()).toEqual([]);
  f.ledger.db.prepare("UPDATE tickets SET status='ended',outcome='cancelled' WHERE id=?").run(other);
  expect(() => f.release()).not.toThrow(); await new Promise<void>((resolve) => queueMicrotask(resolve)); expect(existsSync(f.path)).toBe(false); expect(f.failures()).toEqual([]);
});
it('B15 releaseTmp on an already absent directory never throws or emits a failure', async () => {
  const f = tmpReleaseFixture(); expect(existsSync(f.path)).toBe(false);
  expect(() => f.release()).not.toThrow(); await new Promise<void>((resolve) => queueMicrotask(resolve)); expect(f.failures()).toEqual([]); expect(f.tickets.get(f.ticket.id)?.outcome).toBe('done');
});
it('B9 releaseTmp explicitly leaves a non-ended ticket directory intact', async () => {
  const { prepareTicketTmp } = await import('../src/workers/sandbox.ts'); const f = tmpReleaseFixture(); prepareTicketTmp(f.ticket.id);
  f.ledger.db.prepare("UPDATE tickets SET status='waiting_user',outcome=NULL WHERE id=?").run(f.ticket.id);
  expect(() => f.release()).not.toThrow(); await new Promise<void>((resolve) => queueMicrotask(resolve)); expect(existsSync(f.path)).toBe(true); expect(f.failures()).toEqual([]);
});
it('releaseTmp never throws when recording a cleanup failure also fails', async () => {
  const { prepareTicketTmp } = await import('../src/workers/sandbox.ts'); const f = tmpReleaseFixture(); prepareTicketTmp(f.ticket.id);
  const target = temp(); rmSync(f.path,{ recursive: true }); symlinkSync(target,f.path);
  const event = vi.spyOn(f.tickets,'event').mockImplementation(() => { throw new Error('event write failed'); });
  try { expect(() => f.release()).not.toThrow(); expect(event).toHaveBeenCalledWith(f.tickets.latest(f.ticket.id)?.id,'tmp_cleanup_failed',{ reason: expect.any(String) }); expect(lstatSync(f.path).isSymbolicLink()).toBe(true); }
  finally { event.mockRestore(); }
});
it('releaseTmp never throws after the database has closed and preserves tmp', async () => {
  const { prepareTicketTmp } = await import('../src/workers/sandbox.ts'); const f = tmpReleaseFixture(); prepareTicketTmp(f.ticket.id); f.ledger.close();
  expect(() => f.release()).not.toThrow(); expect(existsSync(f.path)).toBe(true);
});


it('npm_config_nodedir 指向真实 Node prefix 且头文件存在，缺失时不伪造', async () => {
  const { workerEnvironment } = await import('../src/workers/sandbox.ts'); const prefix = dirname(dirname(realpathSync(process.execPath))); const header = join(prefix,'include/node/node.h');
  const env = workerEnvironment(temp(),identity);
  if (existsSync(header)) { expect(env.npm_config_nodedir).toBe(prefix); expect(existsSync(join(present(env.npm_config_nodedir),'include/node/node.h'))).toBe(true); }
  else expect(env).not.toHaveProperty('npm_config_nodedir');
  const spy = vi.mocked(fs.existsSync).mockReturnValue(false);
  try { expect(workerEnvironment(temp(),identity)).not.toHaveProperty('npm_config_nodedir'); } finally { spy.mockRestore(); }
});
it('core git 不继承 HOME/XDG_CONFIG_HOME 的全局 ignore：status 可见且 check-ignore 退出 1', () => {
  const d = temp(); const repo = repoAt(d); const home = join(d,'home'); const xdg = join(d,'xdg');
  mkdirSync(join(home,'.config/git'),{ recursive: true }); mkdirSync(join(xdg,'git'),{ recursive: true });
  writeFileSync(join(home,'.config/git/ignore'),'probe-home\n'); writeFileSync(join(xdg,'git/ignore'),'probe-xdg\n');
  writeFileSync(join(repo,'probe-home'),'home'); writeFileSync(join(repo,'probe-xdg'),'xdg');
  const previous = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  try {
    process.env.HOME = home; process.env.XDG_CONFIG_HOME = xdg;
    expect(git(repo,['status','--porcelain'])).toBe('?? probe-home\n?? probe-xdg');
    for (const file of ['probe-home','probe-xdg']) {
      try { git(repo,['check-ignore',file]); throw new Error('check-ignore 不应成功'); } catch (error) { expect(error).toMatchObject({ status: 1 }); }
    }
  } finally {
    if (previous.HOME === undefined) delete process.env.HOME; else process.env.HOME = previous.HOME;
    if (previous.XDG_CONFIG_HOME === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = previous.XDG_CONFIG_HOME;
  }
});
