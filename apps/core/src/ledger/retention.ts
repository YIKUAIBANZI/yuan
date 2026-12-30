import { LEDGER_ONLY_EVENT_KINDS } from '@yuan/shared';
import { pruneResults } from '../agent/clip.ts';
import { backedUpToday } from '../ops/backup.ts';
import { zonedTimestamp } from '../memory/archive.ts';
import type { Ledger } from './db.ts';

const DAY = 86_400_000;

/** 只增不删的表里过了保留期的行。时间一律过 julianday，带不带时区偏移都比得对。 */
export function pruneLedger(ledger: Ledger, now: Date): Record<string, number> {
  const { db } = ledger;
  const before = (days: number) => new Date(now.getTime() - days * DAY).toISOString();
  const old = before(90);
  const run = (sql: string, ...args: unknown[]) => db.prepare(sql).run(...args).changes;
  return db.transaction(() => ({
    card_nonces: run(`DELETE FROM card_nonces WHERE julianday(issued_at)<julianday(?)
      OR session_id IN (SELECT id FROM board_sessions WHERE revoked_at IS NOT NULL OR julianday(expires_at)<=julianday(?))`, before(30), now.toISOString()),
    // 令牌外键指着会话，所以排在令牌后面。
    board_sessions: run(`DELETE FROM board_sessions WHERE (julianday(revoked_at)<julianday(?) OR julianday(expires_at)<julianday(?))
      AND id NOT IN (SELECT session_id FROM card_nonces)`, old, old),
    // 带文件的发送记录都不删，files: 还靠旧行挡住同一批产物重发；fail: 按同一轮已有几条编号，删一部分下一条会撞号被吞；
    // 提醒那轮的 send: 是看板判断「送达渠道没有」的依据。
    effects: run(`DELETE FROM effects WHERE kind='channel_send' AND status='done' AND julianday(created_at)<julianday(?)
      AND op_id NOT LIKE 'files:%' AND COALESCE(json_array_length(payload,'$.files'),0)=0 AND op_id NOT LIKE 'fail:%'
      AND op_id NOT IN (SELECT 'send:'||r.turn_id FROM schedule_runs r JOIN schedules s ON s.id=r.schedule_id WHERE s.purpose='reminder' AND r.turn_id IS NOT NULL)`, old),
    quota_samples: run(`DELETE FROM quota_samples WHERE julianday(at)<julianday(?)
      AND id NOT IN (SELECT id FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY who, window ORDER BY at DESC, id DESC) AS n FROM quota_samples) WHERE n=1)`, old),
    // 回执只供同一轮重放：这三种轮不会再以同一轮号打开；running、interrupted 还要接着跑，failed 等主人再开口会重开，删了就会重做一遍。
    brain_tool_calls: run(`DELETE FROM brain_tool_calls WHERE turn_id IN (SELECT id FROM turns
      WHERE status IN ('replied','silent','stopped') AND julianday(ended_at)<julianday(?))`, before(7)),
    // 只清连着刷的思考：一串的头一条留着，任务卡数出来的条数和对话流的分段都不变；消息、工具更新、计划在任务详情里读得到。
    // 每个派工最新一条不删，全表最大的 id（游标）因此也删不到。
    worker_events: run(`DELETE FROM worker_events WHERE id IN (SELECT id FROM (
        SELECT e.id, e.kind, e.at, t.status,
          LAG(e.kind) OVER (PARTITION BY a.ticket_id ORDER BY e.id) AS previous,
          ROW_NUMBER() OVER (PARTITION BY e.assignment_id, e.kind ORDER BY e.id DESC) AS newest
        FROM worker_events e JOIN assignments a ON a.id=e.assignment_id JOIN tickets t ON t.id=a.ticket_id
        WHERE e.kind NOT IN (${LEDGER_ONLY_EVENT_KINDS.map(() => '?').join(',')})
      ) WHERE kind='thought' AND previous='thought' AND newest>1 AND status='ended' AND julianday(at)<julianday(?))`, ...LEDGER_ONLY_EVENT_KINDS, old),
  }))();
}

/** 一天一次，排在当天备份后面：删掉的行在快照里还找得到。 */
export function dailyRetention(o: { ledger: Ledger; dataDir: string; timezone: string; now: () => Date; log: (entry: { type: string; table: string; removed: number }) => void }): () => void {
  let doneFor: string | null = null;
  return () => {
    const at = o.now(); const today = zonedTimestamp(at, o.timezone).slice(0, 10);
    if (today === doneFor || !backedUpToday(o.dataDir, o.timezone, at)) return;
    for (const [table, removed] of Object.entries({ ...pruneLedger(o.ledger, at), results: pruneResults(o.dataDir, at) })) if (removed) o.log({ type: 'retention', table, removed });
    doneFor = today;
  };
}
