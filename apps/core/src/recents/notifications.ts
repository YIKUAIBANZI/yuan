import { createHash } from 'node:crypto';
import type { NotificationView } from '@yuan/shared';
import type { Ledger } from '../ledger/db.ts';
import { createSchedule } from '../scheduler/store.ts';

export const fingerprint = (...parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

export function notify(ledger: Ledger, text: string, at: Date, now: Date, recentId: string | null, sources: string[]) {
  const stamp = at.toISOString();
  const key = fingerprint(recentId ?? [sources, text.trim()], stamp);
  const old = ledger.db.prepare('SELECT id FROM schedules WHERE notification_key=? AND deleted_at IS NULL').get(key) as { id: string } | undefined;
  if (old) {
    // 主人在看板、手机上关过的，他又说了一遍就重新打开。
    ledger.db.prepare('UPDATE schedules SET enabled=1,next_at=at,name=?,prompt=?,updated_at=? WHERE id=? AND enabled=0').run(text, text, now.toISOString(), old.id);
    return old.id;
  }
  if (recentId && ledger.db.prepare('SELECT 1 FROM recents WHERE id=? AND remind_at=? AND reminder_cancelled_at IS NULL').get(recentId, stamp)) return recentId;
  const schedule = createSchedule(ledger, { name: text, prompt: text, kind: 'once', cron: null, at: stamp, next_at: stamp }, now);
  ledger.db.prepare("UPDATE schedules SET recent_id=?,purpose='reminder',notification_key=?,src_event_ids=? WHERE id=?").run(recentId, key, JSON.stringify(sources), schedule.id);
  return schedule.id;
}

export function notifications(ledger: Ledger) {
  return ledger.db.prepare(`SELECT s.id,s.recent_id,s.name,s.at,json_extract(s.src_event_ids,'$[0]') source_id,CASE
      WHEN s.deleted_at IS NOT NULL THEN '已取消'
      WHEN r.status='sent' AND e.status='done' AND json_valid(e.result) AND json_extract(e.result,'$.sent_via') IS NOT NULL THEN '已送达渠道'
      WHEN r.status='sent' AND e.status IN ('failed','done') THEN '渠道失败 · 仅看板'
      WHEN r.status='sent' AND e.status IN ('pending','inflight') THEN '发送中'
      WHEN r.status='sent' THEN '已回复'
      WHEN r.status='silent' THEN '静默'
      WHEN r.status='failed' THEN '失败'
      WHEN r.status='running' THEN '已触发'
      WHEN r.status='skipped' THEN '跳过'
      WHEN s.enabled THEN '待触发' ELSE '已停用' END state
    FROM schedules s LEFT JOIN schedule_runs r ON r.id=(SELECT id FROM schedule_runs WHERE schedule_id=s.id ORDER BY due_at DESC LIMIT 1)
    LEFT JOIN effects e ON e.op_id='send:' || r.turn_id
    WHERE purpose='reminder' AND s.kind='once' AND notification_key IS NOT NULL
    UNION ALL SELECT id,id,text,remind_at,NULL,CASE WHEN reminded_at IS NOT NULL THEN '已处理'
      WHEN reminder_cancelled_at IS NOT NULL THEN '已取消' WHEN status='live' THEN '待触发' ELSE '已关闭' END FROM recents WHERE remind_at IS NOT NULL ORDER BY at`).all() as NotificationView[];
}
