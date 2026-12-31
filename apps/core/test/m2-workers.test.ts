import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import { AcpAdapter, adapterCommand } from '../src/workers/acp-adapter.ts';
import { permissionPolicy } from '../src/workers/permission-policy.ts';
import { loadWorkers, looseTier, workerTier } from '../src/workers/registry.ts';
import { initDataDir } from '../src/init.ts';
import { git, ensureWorktree, validateRepo } from '../src/workers/worktree.ts';
import type { WorkerHandle, WorkerStart } from '@yuan/shared';
import { jsonLines } from './helpers.ts';
import { platform } from '../src/platform/index.ts';
const dirs: string[] = []; const handles: WorkerHandle[] = []; const pids: number[] = [];
function temp() { const dir = mkdtempSync(join(tmpdir(), 'yuan-worker-')); dirs.push(dir); return dir; }
afterEach(async () => { for (const h of handles.splice(0)) await h.kill(); for (const pid of pids.splice(0)) expect(() => process.kill(pid, 0)).toThrow(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
export const fakeFile = fileURLToPath(new URL('./fake-acp-agent.ts', import.meta.url));
function request(tool: string, input: Record<string, unknown>) { return { toolCall: { toolCallId: 'toolu_x', kind: 'edit', status: 'pending', title: tool, name: tool, rawInput: input } }; }
it('strict workers config: unknown fields, blank values, multiple docs and invalid YAML are errors', () => {
  const dir = temp(); initDataDir(dir); const file = join(dir, 'config/workers.yaml');
  const good = readFileSync(file, 'utf8');
  for (const text of [good + '\nunknown: true', good + '\nclaude: " "', good + '\n---\n{}', 'bash_allow: [']) {
    writeFileSync(file, text); expect(() => loadWorkers(file)).toThrow();
  }
});
it('旧 workers.yaml 里留着 repo_roots 照常读，字段被丢掉；别的写错的键仍然报错', () => {
  const dir = temp(); initDataDir(dir); const file = join(dir, 'config/workers.yaml');
  const good = readFileSync(file, 'utf8');
  writeFileSync(file, good + `\nrepo_roots:\n  - ${dir}\n`);
  expect(loadWorkers(file)).not.toHaveProperty('repo_roots');
  writeFileSync(file, good + `\nrepo_rootz:\n  - ${dir}\n`);
  expect(() => loadWorkers(file)).toThrow();
});
it('strict tier permission table denies outside, symlinks, protected paths, expansion, dangerous git options and malformed tools', () => {
  const cwd = temp(); const outside = temp(); symlinkSync(outside, join(cwd, 'link')); mkdirSync(join(cwd, 'safe')); symlinkSync(join(cwd, 'safe'), join(cwd, 'alias'));
  const allow = ['git status', 'git diff', 'git commit', 'git grep', 'git mv', 'git rm', 'pnpm test'];
  for (const path of ['../outside', outside, 'link/new/file', '.git', '.GIT/config', '.claude/x', '.CLAUDE/x', '.mcp.json', 'safe/.MCP.JSON', 'safe/.git/../x']) for (const tool of ['Read','Write','Edit']) expect(permissionPolicy(request(tool, { file_path: path }), cwd, allow, 'strict').allow, `${tool} ${path}`).toBe(false);
  for (const command of ['git status && pwd','git status | cat','git status;pwd','git status $(pwd)','git status `pwd`','git status >x','git status\npwd','git -C /tmp status','git -c x=y status','git diff --output x','git diff --output=x','git statusx','FOO=1 git status','git grep -O x','git diff --ext-diff','git diff --textconv','git diff --no-index','git mv a .claude/x','git rm ../x','curl example.com','git status "$X"','git status "`pwd`"','git status "unclosed','git --git-dir=x status','git diff --exec-path=x','git show --work-tree=x']) expect(permissionPolicy(request('Bash', { command }), cwd, allow, 'strict').allow, command).toBe(false);
  // 真 git 实测过能执行外部程序或读 worktree 外文件的写法。
  for (const command of ['git grep -nO./evil.sh x','git grep --open=./evil.sh x','git grep --open-files=./evil.sh x','git grep -iO./evil.sh x','git diff --outp=x','git diff --ext-d','git diff f.txt ../outside','git diff f.txt ~/secret',`git diff f.txt ${outside}`,'git commit -F ../x','git commit -t ../x','git commit --file=../x','git commit --template=../x','git add --pathspec-from-file=../x','git add *','git diff {a,b}','git show HEAD:../x','pytest ../x','pytest -c ../x','pytest -p evil','pnpm test --reporter=../x']) expect(permissionPolicy(request('Bash', { command }), cwd, [...allow, 'git add', 'git show', 'pytest'], 'strict').allow, command).toBe(false);
  expect(permissionPolicy(request('Bash', { command: 'pnpm test', run_in_background: true }), cwd, allow, 'strict').allow).toBe(false);
  for (const command of ['git status --short','git diff --stat HEAD~1','git log --oneline -5','git log -n 5 --format=%h','git add -A','git add safe/a.ts','git commit -am "x"','git grep -n "a..b" -- safe','git grep -e foo','git mv safe/a safe/b','git rm -r safe/a','git diff HEAD..main -- safe']) expect(permissionPolicy(request('Bash', { command }), cwd, [...allow, 'git add', 'git show', 'git log'], 'strict').allow, command).toBe(true);
  // 工具名只认 toolCall.name，title 和 _meta 都不算。
  expect(permissionPolicy({ toolCall: { title: 'Write', rawInput: { file_path: 'safe/a' } } }, cwd, allow, 'strict').allow).toBe(false);
  expect(permissionPolicy({ toolCall: { _meta: { claudeCode: { toolName: 'Write' } }, rawInput: { file_path: 'safe/a' } } }, cwd, allow, 'strict').allow).toBe(false);
  for (const bad of [null, {}, request('Unknown', {}), request('Write', {}), request('Bash', {})]) expect(permissionPolicy(bad, cwd, allow, 'strict').allow).toBe(false);
  // 真工人写过的提交信息：括号、尖括号、换行都在双引号内。
  for (const command of ['git commit -m "fix: correct add() to return a + b"', 'git commit -m "fix\n\nCo-Authored-By: X <x@example.invalid>" -m ""']) expect(permissionPolicy(request('Bash', { command }), cwd, allow, 'strict').allow, command).toBe(true);
  for (const command of ['git commit -m "$(cat x)"', 'git commit -m "a`pwd`"', 'git commit -m a\npwd', 'git commit -m "a" (pwd)', 'git commit -m "a" > x']) expect(permissionPolicy(request('Bash', { command }), cwd, allow, 'strict').allow, command).toBe(false);
  for (const command of ['git commit -m "add test"', 'pnpm test', "git commit -m '$literal; & | ` ( ) < >'"]) expect(permissionPolicy(request('Bash', { command }), cwd, allow, 'strict').allow).toBe(true);
  expect(permissionPolicy(request('Write', { file_path: 'safe/new/file' }), cwd, allow, 'strict').allow).toBe(true);
  expect(permissionPolicy(request('Read', { file_path: 'alias/new' }), cwd, allow, 'strict').allow).toBe(true);
});
it('sandbox tier lets any command through except floor actions, deletes and background runs; file paths stay checked', () => {
  const cwd = temp(); const outside = temp();
  for (const command of ['curl example.com', 'brew install jq', 'npm install -g tsx', 'python3 -c "print(1)" | cat', 'git status; pwd']) expect(permissionPolicy(request('Bash', { command }), cwd, [], 'sandbox').allow, command).toBe(true);
  // 删 /tmp 下的放行；工人里 TMPDIR 就是 /tmp，删的目标要放到临时目录外才测得到。
  for (const command of ['curl example.com && rm -rf /opt/build', 'git push origin main', 'git merge main', 'npm publish', 'vercel deploy', 'gh pr create', 'security find-generic-password -s x']) expect(permissionPolicy(request('Bash', { command }), cwd, [], 'sandbox').allow, command).toBe(false);
  expect(permissionPolicy(request('Bash', { command: 'pnpm test', run_in_background: true }), cwd, [], 'sandbox').allow).toBe(false);
  for (const tool of ['Read', 'Write', 'Edit']) expect(permissionPolicy(request(tool, { file_path: join(outside, 'x') }), cwd, [], 'sandbox').allow).toBe(false);
});
it.skipIf(platform.info.os === 'windows')('新装的默认进沙盒；workers.yaml 里没写 sandbox 的老目录照旧不进；strict_dirs 两种都走严管档', () => {
  const dir = temp(); initDataDir(dir); const file = join(dir, 'config/workers.yaml');
  const strict = join(dir, 'work'); const repo = join(strict, 'repo'); const other = join(dir, 'other'); mkdirSync(repo, { recursive: true }); mkdirSync(other);
  expect(workerTier(loadWorkers(file), repo)).toBe('sandbox'); expect(looseTier(loadWorkers(file))).toBe('sandbox');
  writeFileSync(file, readFileSync(file, 'utf8').replace(/^sandbox: true$/m, '') + `\nstrict_dirs: [${strict}]\n`);
  const workers = loadWorkers(file);
  expect(workerTier(workers, repo)).toBe('strict'); expect(workerTier(workers, strict)).toBe('strict'); expect(workerTier(workers, other)).toBe('open');
  workers.sandbox = true;
  expect(workerTier(workers, repo)).toBe('strict'); expect(workerTier(workers, other)).toBe('sandbox'); expect(looseTier(workers)).toBe('sandbox');
});
it('worktree rejects non-repo paths, resolves symlinks, preserves HEAD baseline, is idempotent and keeps uncommitted changes out', () => {
  const dir = temp(); const repo = join(dir, 'repo'); mkdirSync(repo); git(repo, ['init']); git(repo, ['-c','user.name=Fake','-c','user.email=fake@example.invalid','commit','--allow-empty','-m','base']);
  writeFileSync(join(repo, 'untracked'), 'not carried');
  const w = ensureWorktree(dir, 'tkt-12345678', '中文标题', repo);
  expect(w.branch).toBe('yuan/12345678-task'); expect(git(w.cwd, ['status','--porcelain'])).toBe('');
  expect(ensureWorktree(dir, 'tkt-12345678', '中文标题', repo, w)).toEqual(w);
  expect(git(repo, ['worktree','list','--porcelain']).match(/worktree /g)).toHaveLength(2);
  expect(() => validateRepo(dir)).toThrow();
  const alias = join(dir, 'alias'); symlinkSync(repo, alias); expect(validateRepo(alias)).toBe(realpathSync(repo));
});
async function start(scene: string, externalId?: string, model?: string) {
  const cwd = temp(); const log = join(cwd, 'rpc.jsonl'); const events: string[] = []; const permissions: boolean[] = [];
  const adapter = new AcpAdapter({ env: { PATH: process.env.PATH, HOME: cwd, ANTHROPIC_API_KEY: 'fake-secret', YUAN_TEST: 'fake-key', CLAUDECODE: '1', ANTHROPIC_MODEL: 'parent-model' }, command: { command: process.execPath, args: [fakeFile, scene, log] }, startupTimeoutMs: 20_000 });
  const input: WorkerStart = { sandbox: {}, env: {}, cwd, executable: process.execPath, prompt: 'fake task', model, externalId,
    onSpawn: (pid) => pids.push(pid), onSession: (id) => { events.push('session:' + id); }, onEvent: (kind) => events.push(kind),
    onPermission: (r, initialized) => { permissions.push(initialized); return initialized ? permissionPolicy(r, cwd, [], 'sandbox') : { allow: false, reason: 'init 前拒绝' }; } };
  const handle = await adapter.start(input); handles.push(handle); return { handle, log, events, permissions };
}
it.each([undefined, 'fake-session'])('new/resume %s sends full options, sets default before prompt and scrubs env', async (external) => {
  for (const model of [undefined, 'fake-model']) {
    const { handle, log } = await start('normal', external, model); expect((await handle.result).stopReason).toBe('end_turn');
    const rows = jsonLines(log); const env = rows[0]?.env as Record<string, string>;
    for (const k of ['ANTHROPIC_API_KEY','YUAN_TEST','CLAUDECODE']) expect(env).not.toHaveProperty(k);
    expect(env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe('1'); expect(env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS).toBe('1'); expect(env.CLAUDE_CODE_EXECUTABLE).toBe(process.execPath);
    if (model) expect(env.ANTHROPIC_MODEL).toBe(model); else expect(env).not.toHaveProperty('ANTHROPIC_MODEL');
    expect(rows.filter((r) => r.method).map((r) => r.method)).toEqual(['initialize', external ? 'session/resume' : 'session/new','session/set_mode','session/prompt']);
    const params = rows[2]?.params as { mcpServers: unknown[]; _meta: { claudeCode: { options: object } } };
    expect(params.mcpServers).toEqual([]); expect(params._meta.claudeCode.options).toEqual({ sandbox: {}, settingSources: [], tools: ['Read','Edit','Write','Bash','Glob','Grep','WebSearch','WebFetch','TodoWrite'], strictMcpConfig: true, mcpServers: [], allowDangerouslySkipPermissions: false, persistSession: true, ...(model && { model }) });
  }
});
it.each(['bad-mode', 'extra-tools', 'mcp', 'model', 'missing-init'])('init %s kills process and fails', async (scene) => { const { handle } = await start(scene, undefined, 'expected-model'); await expect(handle.result).rejects.toThrow(); });
it('setMode failure never sends prompt and kills process', async () => { await expect(start('set-mode-fail')).rejects.toThrow('default');
  const cwd = dirs.at(-1); if (!cwd) throw new Error('missing cwd');
  expect(jsonLines(join(cwd, 'rpc.jsonl')).some((r) => r.method === 'session/prompt')).toBe(false); });
it.each([undefined, 'fake-session'])('settings.local.json refuses %s before spawn', async (externalId) => {
  const cwd = temp(); mkdirSync(join(cwd, '.claude')); writeFileSync(join(cwd, '.claude/settings.local.json'), '{}');
  const adapter = new AcpAdapter({ env: {}, command: { command: '/does-not-exist', args: [] } });
  await expect(adapter.start({ sandbox: {}, env: {}, cwd, executable: process.execPath, externalId, prompt: '', onEvent: () => {}, onPermission: () => ({ allow: true, reason: '' }), onSession: () => {}, onSpawn: () => { throw new Error('must not spawn'); } })).rejects.toThrow('settings.local.json');
});
it.each(['permission', 'pre-init'])('permission %s chooses reject_once, never always', async (scene) => {
  const { handle, log, permissions } = await start(scene); await handle.result;
  expect(permissions).toEqual([scene !== 'pre-init']);
  const reply = jsonLines(log).find((r) => r.id === (scene === 'pre-init' ? 900 : 901));
  expect(reply?.result).toEqual({ outcome: { outcome: 'selected', optionId: 'reject' } });
});
it('silent worker stays alive and cancellable, crash rejects without fabricating stop', async () => {
  const { handle } = await start('silent'); let done = false; void handle.result.finally(() => { done = true; });
  await new Promise((r) => setTimeout(r, 80)); expect(done).toBe(false); await handle.cancel(); expect((await handle.result).stopReason).toBe('cancelled');
  const crashed = await start('crash'); await expect(crashed.handle.result).rejects.toThrow();
});

it('resolves the locked ACP executable entry without launching the library or npx', () => {
  const command = adapterCommand(); expect(command.command).toBe(process.execPath);
  expect(command.args[0]).toMatch(/claude-agent-acp[\\/]dist[\\/]index\.js$/);
  expect(readFileSync(command.args[0] ?? '', 'utf8')).toContain('serveAcp');
});
