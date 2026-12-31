// 工人自己的待办清单：ACP 的 plan 更新每次发整份，取最后一份就是现状。
import type { Ledger } from './db.ts';
import { brief } from '../workers/question.ts';

const NAME_MAX = 40;
type Step = { content: string; status?: string };
/** 这次要说的进展：刚做完哪几步、接着哪步、一共做到第几步。 */
export type NewSteps = { finished: string[]; next?: string; done: number; total: number };

const stepsOf = (payload: string): Step[] => (JSON.parse(payload) as { entries?: Step[] }).entries ?? [];
const finishedOf = (steps: Step[]) => steps.filter(s => s.status === 'completed');

export function progressOf(payload: string | undefined): { done: number; total: number } | undefined {
  const steps = payload === undefined ? [] : stepsOf(payload);
  return steps.length ? { done: finishedOf(steps).length, total: steps.length } : undefined;
}
/** since（毫秒）之后新做完的步骤；没有就是 undefined。 */
export function newSteps(ledger: Ledger, ticketId: string, since: number): NewSteps | undefined {
  const db = ledger.db;
  const now = db.prepare("SELECT e.payload FROM assignments a JOIN worker_events e ON e.id=(SELECT id FROM worker_events WHERE assignment_id=a.id AND kind='plan' ORDER BY id DESC LIMIT 1) WHERE a.ticket_id=? ORDER BY a.rowid DESC LIMIT 1").pluck().get(ticketId) as string | undefined;
  if (now === undefined) return undefined;
  // 每次派工各看一份：续跑的工人会重列清单，前一次做完的同名步骤不算新的。
  const before = db.prepare("SELECT e.payload FROM assignments a JOIN worker_events e ON e.id=(SELECT id FROM worker_events WHERE assignment_id=a.id AND kind='plan' AND at<=? ORDER BY id DESC LIMIT 1) WHERE a.ticket_id=?").pluck().all(new Date(since).toISOString(), ticketId) as string[];
  const old = new Set(before.flatMap(p => finishedOf(stepsOf(p)).map(s => s.content)));
  const steps = stepsOf(now); const done = finishedOf(steps);
  const finished = [...new Set(done.map(s => s.content))].filter(c => !old.has(c));
  if (!finished.length) return undefined;
  const next = steps.find(s => s.status === 'in_progress');
  // 句号是汇报的收尾，步骤名里的换掉。
  const name = (s: string) => brief(s, NAME_MAX).replaceAll('。', '，');
  return { finished: finished.map(name), ...(next && { next: name(next.content) }), done: done.length, total: steps.length };
}
