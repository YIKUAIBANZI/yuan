// 真账本、真仓库上演工人和旁人交错的 git 动作，问收尾对账停不停。
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';
import { Ledger } from '../../src/ledger/db.ts';
import { Tickets } from '../../src/ledger/tickets.ts';
import { initDataDir } from '../../src/init.ts';
import { openGitTrace } from '../../src/workers/git-trace.ts';
import { snapshotRefs } from '../../src/workers/refs-snapshot.ts';
import { completionBlockers } from '../../src/workers/run/completion-gate.ts';
import { touchedBefore } from '../../src/workers/run/refs-touched.ts';
import type { RunnerState } from '../../src/workers/run/state.ts';
import { prepareTicketTmp, ticketTmpPath } from '../../src/workers/sandbox.ts';
import type { Draw } from './kit.ts';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-refs2-'))); initDataDir(root);
const ledger = new Ledger(root); const tickets = new Tickets(ledger);
const made: string[] = [];
afterAll(() => { ledger.close(); for (const id of made) rmSync(ticketTmpPath(id), { recursive: true, force: true }); rmSync(root, { recursive: true, force: true }); });

const who = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const git = (cwd: string, args: string[], env: Record<string, string> = {}) => execFileSync('git', args, { cwd, env: { PATH: process.env.PATH, HOME: root, ...who, ...env }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const commit = (cwd: string, env?: Record<string, string>) => git(cwd, ['commit', '-q', '--allow-empty', '-m', `c${Math.random()}`], env);
const run = {
  options: { ledger }, tickets, note: (_t: string, error: unknown) => { throw error; },
  event: (id: string, kind: string, payload: unknown) => ledger.db.prepare('INSERT INTO worker_events(assignment_id,kind,payload,at) VALUES(?,?,?,?)').run(id, kind, JSON.stringify(payload), new Date().toISOString()),
} as unknown as RunnerState;

let n = 0;
export function world() {
  const d = join(root, String(n++)); const repo = join(d, 'repo'); const other = join(d, 'other-repo');
  for (const r of [repo, other]) { mkdirSync(r, { recursive: true }); git(r, ['init', '-q', '-b', 'main']); commit(r); }
  for (const b of ['doomed-w', 'doomed-o']) git(repo, ['branch', b]);
  const open = (name: string, at: string) => {
    const ticket = tickets.dispatch(`${n}-${name}`, { title: name, goal: 'g', repo: at, worker: 'fake', threadId: 'thr-main', nodeId: 'mac', completion: [] });
    made.push(ticket.id);
    const a = tickets.latest(ticket.id) as NonNullable<ReturnType<Tickets['latest']>>;
    const cwd = join(d, `wt-${name}`); git(repo, ['worktree', 'add', '-q', '-b', `yuan/${name}`, cwd]);
    ledger.db.prepare('UPDATE sessions SET branch=?,cwd=? WHERE id=?').run(`yuan/${name}`, cwd, a.session_id);
    return { ticket, a, cwd };
  };
  // foreign 是别的仓库的票，本仓库里同名的分支不归它。
  const own = open('own', repo); const peer = open('peer', repo); const foreign = open('foreign', other);
  return { d, repo, own, peer, foreign };
}
type World = ReturnType<typeof world>;

let k = 0;
// 每个动作回报它动了哪个名字；null 是没动本仓库。
const OPS = {
  ownCommit: (w: World, env: Record<string, string>) => { commit(w.own.cwd, env); return 'refs/heads/yuan/own'; },
  mainCommit: (w: World, env: Record<string, string>) => { commit(w.repo, env); return 'refs/heads/main'; },
  branch: (w: World, env: Record<string, string>, me: string) => { const b = `${me}/b${k++}`; git(w.repo, ['branch', b], env); return `refs/heads/${b}`; },
  drop: (w: World, env: Record<string, string>, me: string) => { git(w.repo, ['branch', '-D', `doomed-${me}`], env); return `refs/heads/doomed-${me}`; },
  tag: (w: World, env: Record<string, string>, me: string) => { const t = `${me}-${k++}`; git(w.repo, ['tag', t], env); return `refs/tags/${t}`; },
  worktree: (w: World, env: Record<string, string>, me: string) => { const p = join(w.d, `${me}-wt${k++}`); git(w.repo, ['worktree', 'add', '-q', '--detach', p], env); return p; },
  clone: (w: World, env: Record<string, string>) => { const p = join(w.d, `clone${k++}`); git(w.d, ['clone', '-q', w.repo, p], env); commit(p, env); git(p, ['tag', 'in-clone'], env); return null; },
  elsewhere: (w: World, env: Record<string, string>) => { const p = join(w.d, `fresh${k++}`); git(w.d, ['init', '-q', '-b', 'main', p], env); commit(p, env); git(p, ['branch', 'doomed-w'], env); return null; },
  peerCommit: (w: World) => { commit(w.peer.cwd); return 'refs/heads/yuan/peer'; },
  foreignCommit: (w: World) => { commit(w.foreign.cwd); return 'refs/heads/yuan/foreign'; },
  unknownYuan: (w: World) => { const b = `yuan/nobody${k++}`; git(w.repo, ['branch', b]); return `refs/heads/${b}`; },
} satisfies Record<string, (w: World, env: Record<string, string>, me: string) => string | null>;
type Kind = keyof typeof OPS;
export const WORKER: Kind[] = ['ownCommit', 'mainCommit', 'branch', 'drop', 'tag', 'worktree', 'clone', 'elsewhere'];
export const OTHERS: Kind[] = ['mainCommit', 'branch', 'drop', 'tag', 'worktree', 'clone', 'peerCommit', 'foreignCommit', 'unknownYuan', 'elsewhere'];
export const steps = (d: Draw) => d.list(() => { const mine = d.bool(); return { mine, kind: d.pick(mine ? WORKER : OTHERS), round: d.int(1, 2) }; }, 0, 5).sort((a, b) => a.round - b.round);

export function play(w: World, list: ReturnType<typeof steps>, traced: boolean) {
  const { ticket, a, cwd } = w.own;
  const before = snapshotRefs(w.repo);
  const mine = new Set<string>(); const theirs = new Set<string>(); const dropped = new Set<string>();
  let id = a.id;
  for (const round of [1, 2]) {
    if (round === 2) {
      // 第一轮断了，原样接着做：基线沿用第一轮的。
      tickets.transition(id, 'unknown');
      const next = `${id}-2`;
      ledger.db.prepare("INSERT INTO assignments(id,ticket_id,session_id,worker,node_id,status) VALUES(?,?,?,?,?,'queued')").run(next, ticket.id, a.session_id, a.worker, a.node_id);
      touchedBefore(run, ticket.id, next, w.repo);
      id = next;
    }
    run.event(id, 'refs_snapshot', before);
    prepareTicketTmp(ticket.id);
    const env = traced ? openGitTrace(ticketTmpPath(ticket.id), id) : {};
    tickets.transition(id, 'starting'); tickets.transition(id, 'running');
    for (const step of list.filter((s) => s.round === round)) {
      const me = step.mine ? 'w' : 'o';
      if (step.kind === 'drop' && dropped.has(me)) continue;
      if (step.kind === 'drop') dropped.add(me);
      const name = OPS[step.kind](w, step.mine ? env : {}, me);
      if (name) (step.mine ? mine : theirs).add(name);
    }
  }
  tickets.transition(id, 'completed');
  const drift = completionBlockers(run, tickets.assignment(id), ticket).drift.map((x) => x.name);
  const own = new Set(['refs/heads/yuan/own', cwd]);
  const moved = (names: Set<string>) => [...names].filter((x) => !own.has(x)).sort();
  return { drift, mine: moved(mine), theirs: moved(theirs) };
}

