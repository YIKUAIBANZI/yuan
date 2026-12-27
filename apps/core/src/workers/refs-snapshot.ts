import { git } from './worktree.ts';
export type RefsSnapshot = { refs: Record<string,string>; worktrees: Record<string,string> };
export function snapshotRefs(repo: string): RefsSnapshot {
  const refs: Record<string,string> = {}; const worktrees: Record<string,string> = {};
  for (const line of git(repo,['for-each-ref','--format=%(refname) %(objectname)'],Number.MAX_SAFE_INTEGER).split('\n')) {
    const [name,sha] = line.split(' '); if (name && sha) refs[name] = sha;
  }
  let path = '';
  for (const line of git(repo,['worktree','list','--porcelain','-z'],Number.MAX_SAFE_INTEGER).split('\0')) {
    if (line.startsWith('worktree ')) path = line.slice(9);
    else if (line.startsWith('HEAD ') && path) worktrees[path] = line.slice(5);
  }
  return { refs, worktrees };
}
export type RefOwner = { branch: string | null; cwd: string | null };
export function refsDrift(before: RefsSnapshot, after: RefsSnapshot, ownBranch: string, ownWorktree: string, others: RefOwner[] = []): { name: string; before: string | null; after: string | null }[] {
  const changes: { name: string; before: string | null; after: string | null }[] = [];
  const branches = new Set(others.filter(s => s.branch?.startsWith('yuan/')).map(s => `refs/heads/${s.branch}`));
  const worktrees = new Set(others.map(s => s.cwd).filter(p => p !== null));
  for (const kind of ['refs','worktrees'] as const) for (const name of [...new Set([...Object.keys(before[kind]),...Object.keys(after[kind])])].sort()) {
    if (name === (kind === 'refs' ? `refs/heads/${ownBranch}` : ownWorktree)) continue;
    if (kind === 'refs' ? branches.has(name) : worktrees.has(name)) continue;
    const old = before[kind][name] ?? null; const next = after[kind][name] ?? null;
    if (old !== next) changes.push({ name, before: old, after: next });
  }
  return changes;
}
