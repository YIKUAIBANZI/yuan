import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expandHome, samePath } from '../platform/paths.ts';
import { inside } from './permission-policy.ts';
// 不继承 Git 配置环境变量；所有 argv 固定构造，不经 shell。
export function git(cwd: string, args: string[], max = 12000, trim = true): string {
  const output = execFileSync('git', args, { cwd, env: { PATH: process.env.PATH, LANG: 'C.UTF-8', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.fsmonitor', GIT_CONFIG_VALUE_0: 'false' }, encoding: 'utf8', timeout: 10000, maxBuffer: 2 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }).slice(0, max);
  return trim ? output.trim() : output;
}
/** 主人点名的仓库都能派：只要路径在、是 git 仓库的根。 */
export function validateRepo(repo: string): string {
  const expanded = expandHome(repo);
  if (expanded === repo && repo.startsWith('~')) throw new Error('不支持 ~user 仓库路径');
  let path: string;
  try { path = realpathSync(expanded); }
  catch (error) {
    if (error instanceof Error && 'code' in error && ['ENOENT', 'ENOTDIR'].includes(String(error.code))) throw new Error(`路径不存在：${repo}`, { cause: error });
    throw error;
  }
  let top: string | null = null;
  try { top = git(path, ['rev-parse', '--show-toplevel']); } catch { /* 不在任何 git 仓库里 */ }
  if (top === null || !samePath(top, path) || git(path, ['rev-parse', '--is-inside-work-tree']) !== 'true') throw new Error(notRepoRoot(path));
  return path;
}
// 元常把仓库的上一层派出去；点出下面真正的仓库，它下一步就能改对。
function notRepoRoot(path: string): string {
  if (!statSync(path).isDirectory()) return `这个路径不是 git 仓库的根目录，是一个文件：${path}`;
  const repos = readdirSync(path, { withFileTypes: true }).filter(e => e.isDirectory() && existsSync(join(path, e.name, '.git'))).map(e => join(path, e.name)).sort().slice(0, 3);
  return `这个路径不是 git 仓库的根目录：${path}${repos.length ? `。下面的 git 仓库：${repos.join('、')}` : ''}`;
}
/** 分支顶端的提交；分支不在了返回 null。 */
export function branchTip(repo: string, branch: string): string | null {
  // --quiet 时分支不存在只回非零退出码。
  try { return git(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`]); } catch { return null; }
}
// 核实时临时把工人的改动换回基线。换之前记下动了哪些路径，放在 git 目录里不算工人的文件：core 这时被杀，下次开工照它换回来。
const swapNote = (cwd: string): string => git(cwd, ['rev-parse', '--path-format=absolute', '--git-path', 'yuan-swapped.json']);
export function noteSwap(cwd: string, swap: { status: string; path: string }[]): void { writeFileSync(swapNote(cwd), JSON.stringify(swap)); }
/** 换回工人提交的样子；没换过就什么都不做。 */
export function undoSwap(cwd: string): void {
  const note = swapNote(cwd);
  if (!existsSync(note)) return;
  const swap = JSON.parse(readFileSync(note, 'utf8')) as { status: string; path: string }[];
  const kept = swap.filter((c) => c.status !== 'D').map((c) => c.path); const deleted = swap.filter((c) => c.status === 'D').map((c) => c.path);
  if (kept.length) git(cwd, ['checkout', 'HEAD', '--', ...kept]);
  if (deleted.length) git(cwd, ['rm', '-q', '-f', '--ignore-unmatch', '--', ...deleted]);
  rmSync(note);
}
/** git 登记着的 worktree 都在哪。 */
export const worktrees = (repo: string): string[] => git(repo, ['worktree', 'list', '--porcelain'], Number.MAX_SAFE_INTEGER).split('\n').flatMap((line) => line.startsWith('worktree ') ? [line.slice(9)] : []);
export function ensureWorktree(dataDir: string, ticketId: string, title: string, repo: string, saved?: { baseline: string | null; branch: string | null }): { cwd: string; branch: string; baseline: string } {
  const source = validateRepo(repo); const root = join(dataDir, 'worktrees'); mkdirSync(root, { recursive: true });
  const cwd = join(root, ticketId);
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'task';
  const branch = saved?.branch ?? `yuan/${ticketId.slice(-8).toLowerCase()}-${slug}`;
  const baseline = saved?.baseline ?? git(source, ['rev-parse', 'HEAD']);
  if (existsSync(cwd)) {
    if (!inside(realpathSync(root), realpathSync(cwd)) || git(cwd, ['branch', '--show-current']) !== branch || !samePath(git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']), git(source, ['rev-parse', '--path-format=absolute', '--git-common-dir']))) throw new Error('已有 worktree 与任务分支不符');
    undoSwap(cwd);
    return { cwd: realpathSync(cwd), branch, baseline };
  }
  // 目录被清掉、分支还在的：工人的提交都在分支上，接回来，不另开。git 还登记着这个没了的目录时会拒绝重建，先销掉这一条。
  if (branchTip(source, branch)) {
    if (worktrees(source).some((at) => samePath(at, join(realpathSync(root), ticketId)))) git(source, ['worktree', 'remove', '--force', cwd]);
    git(source, ['worktree', 'add', cwd, branch]);
  } else git(source, ['worktree', 'add', '-b', branch, cwd, baseline]);
  return { cwd: realpathSync(cwd), branch, baseline };
}
