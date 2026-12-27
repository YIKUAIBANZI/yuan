import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { git } from '../workers/worktree.ts';

/** 正在跑的这个元自己的代码在哪。派给工人改的是它，就是元在改自己。 */
export const SELF_REPO = realpathSync(fileURLToPath(new URL('../../../../', import.meta.url)));
export const SELF_SKILL = '修元自己';
const MIGRATIONS = 'apps/core/migrations';

const lines = (text: string) => text.split('\n').filter(Boolean);
const some = (paths: string[]) => paths.length <= 5 ? paths.join('、') : `${paths.slice(0, 5).join('、')} 等 ${paths.length} 个`;

/** 仓库里没提交的文件（含没跟踪的）。工人从 HEAD 开分支，看不到它们。 */
export function inFlight(repo: string): string[] {
  return git(repo, ['status', '--porcelain', '-z', '--no-renames', '--untracked-files=all'], Number.MAX_SAFE_INTEGER, false).split('\0').filter(Boolean).map((l) => l.slice(3));
}

export type Landed = { ok: true; text: string } | { ok: false; code: string; reason: string };

/** 把做完的任务分支合进主仓库当前的分支。先在内存里试合，撞了就原样不动，只说撞在哪。 */
export function landBranch(repo: string, branch: string, title: string): Landed {
  const on = git(repo, ['branch', '--show-current']);
  if (!on) return { ok: false, code: 'detached', reason: '主仓库现在不在任何分支上，合不了。' };
  const ahead = Number(git(repo, ['rev-list', '--count', `HEAD..refs/heads/${branch}`]));
  if (!ahead) return { ok: true, text: `「${title}」的改动已经在 ${on} 里了。` };
  // 两单各自取了同一个迁移号：后合的那份建表语句会被账本跳过，号得先改。
  const top = Math.max(0, ...lines(git(repo, ['ls-tree', '--name-only', 'HEAD', `${MIGRATIONS}/`], Number.MAX_SAFE_INTEGER)).map((f) => Number.parseInt(basename(f), 10)).filter(Number.isFinite));
  const clash = lines(git(repo, ['diff', '--name-only', '--diff-filter=A', `HEAD...refs/heads/${branch}`, '--', MIGRATIONS], Number.MAX_SAFE_INTEGER)).filter((f) => Number.parseInt(basename(f), 10) <= top);
  if (clash.length) return { ok: false, code: 'migration_clash', reason: `迁移号撞了：${some(clash)}，${on} 已经用到 ${top}。让工人把号往后挪再合。` };
  let tree: string;
  try { tree = git(repo, ['merge-tree', '--write-tree', '--name-only', '--no-messages', 'HEAD', `refs/heads/${branch}`], Number.MAX_SAFE_INTEGER); }
  catch (error) {
    // 退出码 1 是有冲突，第一行是树，后面是撞了的文件；别的退出码是真出错。
    const e = error as { status?: number; stdout?: string };
    if (e.status !== 1) throw error;
    return { ok: false, code: 'conflict', reason: `和 ${on} 上后来的改动撞了：${some(lines(e.stdout ?? '').slice(1))}。让工人在这单分支上先合 ${on} 再交。` };
  }
  const dirty = new Set(inFlight(repo));
  const busy = lines(git(repo, ['diff', '--name-only', '--no-renames', 'HEAD', tree], Number.MAX_SAFE_INTEGER)).filter((f) => dirty.has(f));
  if (busy.length) return { ok: false, code: 'in_flight', reason: `主仓库里这些文件有没提交的改动，合进来会盖掉：${some(busy)}。先把它们提交或收走。` };
  // 不用 git merge：暂存区里有任何东西它都拒绝，而主仓库里常有别的会话暂存着的改动。只换这单动到的文件，别的原样留着。
  const head = git(repo, ['rev-parse', 'HEAD']);
  // 署主人的名要读他的全局 git 配置，git() 特意不读，所以这一条单独跑。
  const merged = execFileSync('git', ['commit-tree', tree, '-p', head, '-p', `refs/heads/${branch}`, '-m', `merge: ${title}（${branch}）`], { cwd: repo, encoding: 'utf8', timeout: 30_000 }).trim();
  git(repo, ['read-tree', '-m', '-u', head, merged]);
  git(repo, ['update-ref', '-m', `land ${branch}`, `refs/heads/${on}`, merged, head]);
  return { ok: true, text: `「${title}」合进 ${on} 了，没推送。现在跑着的还是旧的，跑一下 pnpm yuan restart 就换上。` };
}
