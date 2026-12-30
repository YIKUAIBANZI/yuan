import type { Ticket } from '@yuan/shared';
import type { Ledger } from '../../ledger/db.ts';
import { listArtifacts, type Artifact } from '../task-dir.ts';
import type { RunnerState } from './state.ts';

type Baseline = Record<string, [size: number, mtimeMs: number]>;

// 一轮从派出或最近一次重开算起；中间催改、补话、暂停、换工人都还是这一轮。
const roundStart = (ledger: Ledger, ticket: Ticket) => ledger.db.prepare('SELECT COALESCE(MAX(saved_at),?) FROM ticket_versions WHERE ticket_id=?').pluck().get(ticket.created_at, ticket.id) as string;

/** 这一轮开工前任务目录里有什么；没记过的（升级前就开了工）是 undefined。 */
export function roundBaseline(ledger: Ledger, ticket: Ticket): Baseline | undefined {
  const payload = ledger.db.prepare("SELECT e.payload FROM worker_events e JOIN assignments a ON a.id=e.assignment_id WHERE a.ticket_id=? AND e.kind='dir_baseline' AND e.at>=? ORDER BY e.id DESC LIMIT 1").pluck().get(ticket.id, roundStart(ledger, ticket)) as string | undefined;
  return payload === undefined ? undefined : (JSON.parse(payload) as { files?: Baseline }).files;
}

export function recordBaseline(run: RunnerState, assignmentId: string, ticket: Ticket, dir: string): void {
  const { ledger } = run.options;
  if (roundBaseline(ledger, ticket)) return;
  // 升级前就开过工的不补记：现在的目录里已经有它自己写的东西。
  if (ledger.db.prepare('SELECT 1 FROM assignments WHERE ticket_id=? AND started_at>=?').get(ticket.id, roundStart(ledger, ticket))) return;
  run.event(assignmentId, 'dir_baseline', { files: Object.fromEntries(listArtifacts(dir, { unreadable: (path, error) => run.note('artifact_dir_unreadable', error, { ticket_id: ticket.id, path }) }).map((f) => [f.rel, [f.size, f.mtimeMs]])) });
}

/** 这一轮里别的票登记过的文件和登记的时刻：本票停着时它们写的，之后没人再动过的不算本票的。 */
export function handedByOthers(ledger: Ledger, ticket: Ticket): Map<string, number> {
  const rows = ledger.db.prepare('SELECT path,MAX(created_at) AS at FROM agent_files WHERE ticket_id<>? AND created_at>=? GROUP BY path').all(ticket.id, roundStart(ledger, ticket)) as { path: string; at: string }[];
  return new Map(rows.map((r) => [r.path, Date.parse(r.at)]));
}

export const changedSince = (baseline: Baseline, f: Artifact): boolean => baseline[f.rel]?.[0] !== f.size || baseline[f.rel]?.[1] !== f.mtimeMs;
