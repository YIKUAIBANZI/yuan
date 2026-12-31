import { closeSync, existsSync, openSync, readSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { git } from './worktree.ts';
import type { RefsSnapshot } from './refs-snapshot.ts';

/** 工人这一轮在本仓库里真动过的 ref，和它切过、挪过 HEAD、增删过的 worktree。 */
export type GitTouched = { refs: string[]; worktrees: string[] };
const file = (tmp: string) => join(tmp, 'yuan-git.log');
const header = (assignmentId: string) => `yuan ${assignmentId}`;

/** 开新一轮的记录，返回给工人进程的环境变量：它起的每个 git（脚本里的也算）都往这里记，别的会话没有这两个变量。 */
export function openGitTrace(tmp: string, assignmentId: string): Record<string, string> {
  writeFileSync(file(tmp), `${header(assignmentId)}\n`);
  return { GIT_TRACE_REFS: file(tmp), GIT_TRACE2_EVENT: file(tmp) };
}

// 工人跑测试会起上万个 git，记录可能上百 MB：按块读，不整个装进内存。
function* linesOf(path: string): Generator<string> {
  const fd = openSync(path, 'r'); const buffer = Buffer.alloc(1 << 20); const decoder = new StringDecoder('utf8');
  try {
    let rest = '';
    for (let n = readSync(fd, buffer); n > 0; n = readSync(fd, buffer)) {
      const lines = (rest + decoder.write(buffer.subarray(0, n))).split('\n');
      rest = lines.pop() ?? '';
      yield* lines;
    }
    if (rest) yield rest;
  } finally { closeSync(fd); }
}

const WRITE = /^\S+ \S+ +\d+: (refs\/\S+) [0-9a-f]+ -> ([0-9a-f]+) \(F=\S+ T=\S+\) "(.*)/;
const RENAME = /^\S+ \S+ +rename_ref: (refs\/\S+) -> (refs\/\S+) /;
const MOVES_HEAD = new Set(['checkout', 'switch', 'reset', 'commit', 'merge', 'rebase', 'cherry-pick', 'revert', 'pull', 'am', 'update-ref', 'symbolic-ref', 'bisect']);
// reflog 说明冒号前那截（commit、merge x、branch），记录和 reflog 里是同一个。
const verb = (message: string) => (message.split(':')[0] ?? '').replace(/"$/, '').trim();

/**
 * 读这一轮的记录；不是这一轮的、没了的返回 null。
 * 记录里也有工人在别处的仓库（测试建的、克隆出来的）写的同名分支：有 reflog 的要在本仓库的 reflog 里对得上提交和动作，标签这类没 reflog 的对提交，删掉的只能对名字。
 */
export function readGitTrace(tmp: string, assignmentId: string, repo: string, before: RefsSnapshot, now: RefsSnapshot): GitTouched | null {
  if (!existsSync(file(tmp))) return null;
  const writes = new Map<string, Set<string>>(); const worktrees = new Set<string>();
  const commands = new Map<string, { argv: string[]; worktree?: string }>(); const clones = new Set<string>();
  const wrote = (name: string, to: string) => { const set = writes.get(name); if (set) set.add(to); else writes.set(name, new Set([to])); };
  const changedWorktrees = Object.keys({ ...before.worktrees, ...now.worktrees }).filter((path) => !(path in before.worktrees && path in now.worktrees));
  let first = true;
  for (const line of linesOf(file(tmp))) {
    if (first) { if (line !== header(assignmentId)) return null; first = false; continue; }
    if (line.startsWith('{')) {
      if (!/^\{"event":"(start|def_repo|cmd_name|exit)"/.test(line)) continue;
      const event = parse(line); if (!event) continue;
      if (event.event === 'start') commands.set(event.sid, { argv: event.argv ?? [] });
      const command = commands.get(event.sid); if (!command) continue;
      if (event.event === 'def_repo') command.worktree = event.worktree;
      if (event.event === 'exit') { commands.delete(event.sid); clones.delete(event.sid); }
      if (event.event !== 'cmd_name') continue;
      if (event.name === 'clone') clones.add(event.sid);
      if (command.worktree && MOVES_HEAD.has(event.name ?? '')) worktrees.add(resolve(command.worktree));
      // 增删 worktree 是在别的目录里执行的，目标只在参数里。
      if (event.name === 'worktree') for (const path of changedWorktrees) if (command.argv.some((arg) => basename(arg) === basename(path))) worktrees.add(path);
      continue;
    }
    const renamed = RENAME.exec(line);
    if (renamed?.[1] && renamed[2]) { wrote(renamed[1], GONE); wrote(renamed[2], `Branch: renamed ${renamed[1]} to ${renamed[2]}`); continue; }
    const write = WRITE.exec(line); if (!write) continue;
    const [, name = '', to = '', message = ''] = write;
    // 只从远端取回来的不算动了什么；推送也会改远端跟踪分支，那个算。
    if (name.startsWith('refs/remotes/') ? message !== 'update by push"' : /: (storing|updating) tag"/.test(message)) continue;
    // 克隆把标签原样抄进新仓库，提交和本仓库的一样，对提交分不出来。
    if (clones.size > 0 && message === '"' && name.startsWith('refs/tags/')) continue;
    wrote(name, /^0+$/.test(to) ? GONE : `${to} ${verb(message)}`);
  }
  if (first) return null;
  const touched = [...writes].filter(([name, set]) => {
    const tip = now.refs[name];
    if (tip === undefined) return name in before.refs && set.has(GONE);
    const log = reflog(repo, name);
    return log.length ? log.some(({ to, subject }) => set.has(subject) || set.has(`${to} ${verb(subject)}`)) : [...set].some((entry) => entry.startsWith(tip));
  });
  return { refs: touched.map(([name]) => name).sort(), worktrees: [...worktrees].sort() };
}
const GONE = 'gone';
type TraceEvent = { event: string; sid: string; argv?: string[]; worktree?: string; name?: string };
// 工人被杀时最后一行可能只写了一半。
function parse(line: string): TraceEvent | null { try { return JSON.parse(line) as TraceEvent; } catch { return null; } }
function reflog(repo: string, name: string): { to: string; subject: string }[] {
  const out = git(repo, ['log', '-g', '--no-show-signature', '--format=%H%x09%gs', name, '--'], Number.MAX_SAFE_INTEGER);
  return out.split('\n').filter(Boolean).map((line) => { const [to = '', subject = ''] = line.split('\t'); return { to, subject }; });
}
