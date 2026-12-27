import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { inside } from './permission-policy.ts';
// 不继承 Git 配置环境变量；所有 argv 固定构造，不经 shell。
export function git(cwd: string, args: string[], max = 12000, trim = true): string {
  const output = execFileSync('git', args, { cwd, env: { PATH: process.env.PATH, LANG: 'C.UTF-8', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.fsmonitor', GIT_CONFIG_VALUE_0: 'false' }, encoding: 'utf8', timeout: 10000, maxBuffer: 2 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }).slice(0, max);
  return trim ? output.trim() : output;
}
/** 主人点名的仓库都能派：只要路径在、是 git 仓库的根。 */
export function validateRepo(repo: string): string {
  const expanded = repo === '~' ? homedir() : repo.startsWith('~/') ? join(homedir(), repo.slice(2)) : repo;
  if (repo.startsWith('~') && repo !== '~' && !repo.startsWith('~/')) throw new Error('不支持 ~user 仓库路径');
  let path: string;
  try { path = realpathSync(expanded); }
  catch (error) {
    if (error instanceof Error && 'code' in error && ['ENOENT', 'ENOTDIR'].includes(String(error.code))) throw new Error(`路径不存在：${repo}`, { cause: error });
    throw error;
  }
  let top: string | null = null;
  try { top = git(path, ['rev-parse', '--show-toplevel']); } catch { /* 不在任何 git 仓库里 */ }
  if (top !== path || git(path, ['rev-parse', '--is-inside-work-tree']) !== 'true') throw new Error(notRepoRoot(path));
  return path;
}
// 元常把仓库的上一层派出去；点出下面真正的仓库，它下一步就能改对。
function notRepoRoot(path: string): string {
  const repos = readdirSync(path, { withFileTypes: true }).filter(e => e.isDirectory() && existsSync(join(path, e.name, '.git'))).map(e => join(path, e.name)).sort().slice(0, 3);
  return `这个路径不是 git 仓库的根目录：${path}${repos.length ? `。下面的 git 仓库：${repos.join('、')}` : ''}`;
}
/** 分支顶端的提交；分支不在了返回 null。 */
export function branchTip(repo: string, branch: string): string | null {
  // --quiet 时分支不存在只回非零退出码。
  try { return git(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`]); } catch { return null; }
}
export function ensureWorktree(dataDir: string, ticketId: string, title: string, repo: string, saved?: { baseline: string | null; branch: string | null }): { cwd: string; branch: string; baseline: string } {
  const source = validateRepo(repo); const root = join(dataDir, 'worktrees'); mkdirSync(root, { recursive: true });
  const cwd = join(root, ticketId);
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'task';
  const branch = saved?.branch ?? `yuan/${ticketId.slice(-8).toLowerCase()}-${slug}`;
  const baseline = saved?.baseline ?? git(source, ['rev-parse', 'HEAD']);
  if (existsSync(cwd)) {
    if (!inside(realpathSync(root), realpathSync(cwd)) || git(cwd, ['branch', '--show-current']) !== branch || git(cwd, ['rev-parse', '--git-common-dir']) !== git(source, ['rev-parse', '--path-format=absolute', '--git-common-dir'])) throw new Error('已有 worktree 与任务分支不符');
    return { cwd: realpathSync(cwd), branch, baseline };
  }
  git(source, ['worktree', 'add', '-b', branch, cwd, baseline]);
  return { cwd: realpathSync(cwd), branch, baseline };
}
