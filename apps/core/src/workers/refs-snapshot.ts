import { resolve } from 'node:path';
import { git } from './worktree.ts';
export type RefsSnapshot = { refs: Record<string,string>; worktrees: Record<string,string> };
export function snapshotRefs(repo: string): RefsSnapshot {
  const refs: Record<string,string> = {}; const worktrees: Record<string,string> = {};
  for (const line of git(repo,['for-each-ref','--format=%(refname) %(objectname)'],Number.MAX_SAFE_INTEGER).split('\n')) {
    const [name,sha] = line.split(' '); if (name && sha) refs[name] = sha;
  }
  let path = '';
  for (const line of git(repo,['worktree','list','--porcelain','-z'],Number.MAX_SAFE_INTEGER).split('\0')) {
    if (line.startsWith('worktree ')) path = resolve(line.slice(9)); // git 在 Windows 上印正斜杠
    else if (line.startsWith('HEAD ') && path) worktrees[path] = line.slice(5);
  }
  return { refs, worktrees };
}
export type RefChange = { name: string; before: string | null; after: string | null };
export type RefOwner = { branch: string | null; cwd: string | null };
/** 账本里别的票的分支和目录，它们自己会变。 */
export function ofOthers(change: RefChange, others: RefOwner[]): boolean {
  return others.some((s) => s.cwd === change.name || (s.branch?.startsWith('yuan/') && change.name === `refs/heads/${s.branch}`));
}
/** worktree 的 HEAD 只是跟着它检出的分支走时，留分支那一条就够了。 */
export function withoutFollowers(changes: RefChange[]): RefChange[] {
  const moved = new Set(changes.filter((c) => c.name.startsWith('refs/heads/')).map((c) => `${c.before} ${c.after}`));
  return changes.filter((c) => c.name.startsWith('refs/') || !moved.has(`${c.before} ${c.after}`));
}
export function refsDrift(before: RefsSnapshot, after: RefsSnapshot, ownBranch: string, ownWorktree: string): RefChange[] {
  const changes: RefChange[] = [];
  for (const kind of ['refs','worktrees'] as const) for (const name of [...new Set([...Object.keys(before[kind]),...Object.keys(after[kind])])].sort()) {
    if (name === (kind === 'refs' ? `refs/heads/${ownBranch}` : ownWorktree)) continue;
    const old = before[kind][name] ?? null; const next = after[kind][name] ?? null;
    if (old !== next) changes.push({ name, before: old, after: next });
  }
  return changes;
}
