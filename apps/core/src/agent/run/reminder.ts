import type { Ledger, Inbound } from '../../ledger/db.ts';
import { lateNote } from '../../scheduler/timing.ts';
import type { Result, Turn } from './turn.ts';
import type { RunState } from './state.ts';

type Due = { name: string; prompt: string; due_at: string; reply_suffix: string | null };

/** 这几条来话里到点的那条提醒：主人自己写的原文和原定的时刻。 */
export function dueReminder(ledger: Ledger, batch: Inbound[]): Due | undefined {
  const q = ledger.db.prepare("SELECT s.name,s.prompt,r.due_at,i.reply_suffix FROM schedule_runs r JOIN schedules s ON s.id=r.schedule_id JOIN inbound i ON i.id=r.inbound_id WHERE r.inbound_id=? AND s.purpose='reminder'");
  return batch.filter((b) => b.source === 'schedule').map((b) => q.get(b.id) as Due | undefined).find((r) => r);
}

/** 主人明说要的通知一定响：模型说不出来就发他的原文。真原因记进日志，不让这句话盖掉。 */
export function orReminder(state: RunState, turn: Turn, result: Result): Result {
  const { ledger } = state.options;
  if (result.kind !== 'failed' || turn.abort.signal.aborted) return result;
  const due = dueReminder(ledger, turn.batch);
  if (!due) return result;
  state.logError('reminder_fallback', result.text, { turn_id: turn.id });
  // 中途插进来的话没人答过：不算进这一轮，放回去另开一轮。
  for (const b of turn.batch) if (b.source === 'chat') turn.consumed.delete(b.id);
  turn.source = 'schedule';
  ledger.db.prepare("UPDATE turns SET source='schedule' WHERE id=?").run(turn.id);
  // 还有聊天在等大脑：开这一轮时抹掉的失败状态放回去，提醒响了不等于大脑好了。
  if (state.pendingOf(turn.conv).some((p) => p.source === 'chat')) {
    if (turn.conv === undefined) { state.status = 'failed'; state.failureText = result.text; } else state.failedConvs.set(turn.conv, result.text);
  }
  // 晚到那句由 finish 接上，里面已经念了名字；名字就是原文时不再念一遍。
  return { kind: 'replied', text: due.reply_suffix && due.name === due.prompt ? '' : `提醒：${due.prompt}` };
}

/** 隔了很久才补上的那句，注明晚了多久。 */
export const lateReminder = (due: Due, now: Date, timezone: string): string => lateNote(due.prompt, new Date(due.due_at), now, timezone) ?? `提醒：${due.prompt}`;
