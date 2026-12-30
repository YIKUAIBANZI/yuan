// 一张票的状态空间：两个测试文件共用，分开放是为了每个文件都跑得快。
import { expect } from 'vitest';
import { Tickets } from '../../src/ledger/tickets.ts';
import { reconcileLedger, retryStart } from '../../src/ledger/reconcile.ts';
import { requestSteer } from '../../src/ledger/steers.ts';
import { retriesUsed } from '../../src/ledger/inbox-actions.ts';
import { resumeDueQuota } from '../../src/workers/quota-resume.ts';
import { finish } from '../../src/workers/run/report.ts';
import { sendSteer } from '../../src/workers/run/steer.ts';
import type { RunnerState } from '../../src/workers/run/state.ts';
import { fixture } from '../m3-fixture.ts';
import { present } from '../helpers.ts';
import { explore } from './kit.ts';

type Row = Record<string, string | number | null>;
const LIVE = ['queued', 'starting', 'running', 'stop_requested'];

/** 真账本加真的收尾、补话、对账代码；工人进程由这里的几步扮演。所有步骤都是同步的。 */
export function world() {
  const f = fixture();
  const real = (f.runner as unknown as { run: RunnerState }).run;
  // 不带模型配置：判官和记忆模型都不碰。
  const run = { ...real, options: { ...real.options, config: undefined }, active: new Map(), verifying: new Map(), finishing: new Map() } as unknown as RunnerState;
  Object.setPrototypeOf(run, Object.getPrototypeOf(real) as object);
  f.workers.workers.other = present(f.workers.workers.fake);
  const db = f.ledger.db; const t: Tickets = run.tickets;
  const all = (sql: string, ...args: unknown[]) => db.prepare(sql).all(...args) as Row[];
  db.exec("UPDATE effects SET status='done'");
  const id = t.dispatch('bfs', { title: 't', goal: 'g', repo: null, taskDir: `${f.d}/work`, worker: 'fake', threadId: 'thr-main', nodeId: 'mac' }).id;
  db.exec(`CREATE TEMP TABLE edges(kind TEXT, a TEXT, b TEXT);
    CREATE TEMP TRIGGER ae AFTER UPDATE OF status ON assignments WHEN OLD.status<>NEW.status BEGIN INSERT INTO edges VALUES('round',OLD.status,NEW.status); END;
    CREATE TEMP TRIGGER te AFTER UPDATE OF status ON tickets WHEN OLD.status<>NEW.status BEGIN INSERT INTO edges VALUES('ticket',OLD.status,NEW.status); END;`);
  const latest = () => present(t.latest(id));
  const need = (ok: boolean) => { if (!ok) throw new Error('这一步现在做不了'); };
  const effect = (kind: string, assignmentId?: string) => all("SELECT id FROM effects WHERE status='pending' AND kind=? AND (? IS NULL OR json_extract(payload,'$.assignmentId')=?) ORDER BY rowid LIMIT 1", kind, assignmentId ?? null, assignmentId ?? null)[0]?.id;
  const done = (e: unknown) => db.prepare("UPDATE effects SET status='done' WHERE id=?").run(e);
  const external = () => t.session(latest().session_id).external_id;
  let n = 0;
  const begin = () => {
    const a = latest(); const e = effect('start_assignment', a.id) ?? effect('resume', a.id);
    need(a.status === 'queued' && e !== undefined);
    done(e); t.transition(a.id, 'starting');
    db.prepare('UPDATE sessions SET external_id=? WHERE id=?').run('ext', a.session_id);
    t.transition(a.id, 'running');
    if (t.get(id)?.status !== 'running') t.setState(id, 'running', null);
  };
  const end = (status: 'completed' | 'failed', said = '做完了', unmarked = false) => { need(latest().status === 'running'); finish(run, latest().id, status, 'end_turn', said, undefined, unmarked); };
  const ops = {
    开工: begin,
    开工失败: () => { const a = latest(); const e = effect('start_assignment', a.id) ?? effect('resume', a.id); need(a.status === 'queued' && e !== undefined && external() !== null); done(e); t.transition(a.id, 'starting'); need(retryStart(t, t.assignment(a.id), '起不来')); },
    做完: () => end('completed'),
    做坏: () => end('failed'),
    提问: () => end('completed', 'YUAN_QUESTION: 用哪个？'),
    含糊提问: () => end('completed', '要不要改？', true),
    查出毛病: () => { need(latest().status === 'running'); t.event(latest().id, 'delivery_check', { checks: [{ status: 'fail', target: 'x', text: 'y' }], said: '交了' }); end('completed'); },
    撞限额: () => { need(latest().status === 'running'); t.event(latest().id, 'worker_quota', { message: '额度用完', raw: '' }); end('completed'); },
    到点续上: () => { need(resumeDueQuota(f.ledger, new Date(Date.now() + 86_400_000), f.workers.workers).includes(id)); },
    暂停: () => { need(t.pause(`pause${n++}`, id)); },
    换人: () => { need(t.pause(`switch${n++}`, id, latest().worker === 'fake' ? 'other' : 'fake')); },
    停止: () => { t.cancel(`stop${n++}`, id); },
    确认停下: () => { need(latest().status === 'stop_requested'); const e = effect('send_cancel'); if (e) done(e); finish(run, latest().id, 'stopped', '已停'); },
    继续: () => { need(t.resume(id)); },
    补话: () => { requestSteer(f.ledger, { ticketId: id, source: 'card', text: '再改', op: `steer${n++}` }); },
    重开: () => { need(t.get(id)?.status === 'ended'); requestSteer(f.ledger, { ticketId: id, source: 'router', text: '接着改', op: `reopen${n++}`, reopen: true }); },
    转交: () => { const e = effect('send_steer'); need(e !== undefined); done(e); void sendSteer(run, id).catch(() => {}); },
    重启: () => { reconcileLedger({ ledger: f.ledger, notify: () => {}, confirmExit: () => true, canSwitch: () => true }); },
    重启丢进程: () => { reconcileLedger({ ledger: f.ledger, notify: () => {}, confirmExit: () => false }); },
    断线: () => { need(['starting', 'running'].includes(latest().status)); reconcileProcessLost(); },
  };
  function reconcileProcessLost() { reconcileLedger({ ledger: f.ledger, notify: () => {}, confirmExit: () => true }); }
  const key = () => {
    const rounds = all('SELECT id,status,cancel_kind,worker,session_id FROM assignments WHERE ticket_id=? ORDER BY rowid', id);
    const at = (a: unknown) => rounds.findIndex((r) => r.id === a);
    return JSON.stringify([
      all('SELECT status,outcome FROM tickets WHERE id=?', id),
      rounds.map((r) => [r.status, r.cancel_kind, r.worker, t.session(r.session_id as string).external_id !== null, all('SELECT kind FROM worker_events WHERE assignment_id=? ORDER BY id', r.id).map((e) => e.kind).filter((k) => ['nudge', 'question_nudge', 'worker_quota', 'delivery_check'].includes(k as string))]),
      all("SELECT kind,status,json_extract(payload,'$.assignmentId') AS a,json_extract(payload,'$.switchTo') AS s FROM effects WHERE status IN ('pending','inflight') ORDER BY rowid").map((e) => [e.kind, at(e.a), e.s]),
      all('SELECT status,assignment_id FROM steers ORDER BY rowid').map((s) => [s.status, at(s.assignment_id)]),
      all('SELECT status FROM delegations ORDER BY rowid'),
    ]);
  };
  return { f, t, id, all, latest, ops, key };
}
export type World = ReturnType<typeof world>;

export const edges = new Set<string>();
const note = (w: World) => { for (const e of w.all('SELECT DISTINCT kind,a,b FROM edges')) edges.add(`${e.kind}:${e.a}>${e.b}`); };

function laws(w: World) {
  const rounds = w.all('SELECT id,status FROM assignments WHERE ticket_id=?', w.id);
  expect(rounds.filter((r) => LIVE.includes(r.status as string)).length).toBeLessThanOrEqual(1);
  for (const r of rounds.filter((x) => x.status === 'queued')) expect(w.all("SELECT 1 FROM effects WHERE status IN ('pending','inflight') AND kind IN ('start_assignment','resume') AND json_extract(payload,'$.assignmentId')=?", r.id)).toHaveLength(1);
  // 独立记账：自动续跑都以 resume: 开头，手动重试以 inbox-retry: 开头。
  const automatic = w.all("SELECT 1 FROM effects WHERE op_id LIKE 'resume:%'").length;
  expect(automatic).toBeLessThanOrEqual(2);
  expect(retriesUsed(w.f.ledger, w.id)).toBe(automatic);
  note(w);
}


/** 先走一段固定的前缀，再从那里往下搜：不同起点各自够得着不同的角落。 */
export function search(prefix: (keyof World['ops'])[], depth: number, names?: (keyof World['ops'])[]) {
  const w = world();
  for (const name of prefix) { w.ops[name](); laws(w); }
  const ops = Object.fromEntries(Object.entries(w.ops).filter(([name]) => !names || names.includes(name as never)).map(([name, op]) => [name, () => { op(); note(w); }]));
  const r = explore(w.f.ledger.db, { ops, key: w.key, invariant: () => laws(w), depth });
  return r;
}

