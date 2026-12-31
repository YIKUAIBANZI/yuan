import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { load } from 'js-yaml';
import type { Schedule, ScheduleRun, ScheduleRunStatus, ScheduleView } from '@yuan/shared';
import type { Ledger } from '../ledger/db.ts';
import { newId } from '../ledger/ids.ts';
import { nextAt } from './timing.ts';

type Row = Omit<Schedule, 'enabled'> & { enabled: number; deleted_at: string | null };
type RunRow = ScheduleRun & { inbound_id: string | null };

const FACTORY = new URL('../../../../config.example/soul/factory-schedules.yaml', import.meta.url);

const toSchedule = (r: Row): Schedule => ({
  id: r.id, ...(r.purpose === 'reminder' && {purpose:r.purpose, recent_id:r.recent_id}), key: r.key, name: r.name, kind: r.kind, cron: r.cron, at: r.at, prompt: r.prompt, enabled: r.enabled === 1,
  conv: r.conv, created_at: r.created_at, updated_at: r.updated_at, next_at: r.next_at,
});

// 出厂提示词存在账本里，改了出厂文件已装的不会跟着变：没动过的旧原文换成新的，主人改过的不动。
// 以后再改出厂提示词，把改之前那版的哈希加进来。
const OLD_FACTORY_PROMPTS: Record<string, string[]> = {
  morning: ['6ca012cb1a2c20d8c955b352bbdfdcd09b3e6f534bb7b3405389b151126a6a5f', 'ee6cefcf7d337035cecc3cdbf7f216c7f75e98a16987d3b3b6b6d63456c5af4e', '86387cafe351c8decd6ecaed2e274bfda19ed5e1fbafe1a7c738530105a76deb', '27567abb523eaa5be5dda1dc04cf6114dc934444ad74c543813abb64049c238d', 'e63df94a06db1d26fab5fd7cb9751e91516e068e75e70b66f7b6ce82f4aa80e3'],
  evening: ['091b3b6a69179047285b6ae9072af299519528858b2af525e55f34069f2d8a4d', 'e3e9142b9e0c6145498f2b25e75c275840dbf08a9b73a916f6207eaf6635d01b', '0b1875bdf50ab76e4e58c421b56cfbf3fc28c6001247b4de26176e9416e67ab9', 'df88bcdc0a2ac5ac596f8190656d01877b5677cd046289bc2f4f542ed3e87249'],
  watch: ['9456d0e998f3dc2857e3b11cc9f0b50cd7bd7f3eefcee64935faec93a230e273'],
};
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

export function seedFactory(ledger: Ledger, timezone: string, now: Date): void {
  const { schedules } = load(readFileSync(FACTORY, 'utf8')) as { schedules: { key: string; name: string; cron: string; enabled: boolean; prompt: string }[] };
  const insert = ledger.db.prepare("INSERT OR IGNORE INTO schedules (id,key,name,kind,cron,prompt,enabled,next_at,created_at,updated_at) VALUES (?,?,?,'cron',?,?,?,?,?,?)");
  const current = ledger.db.prepare('SELECT id,prompt FROM schedules WHERE key=?');
  const refresh = ledger.db.prepare('UPDATE schedules SET prompt=?, updated_at=? WHERE id=?');
  const stamp = now.toISOString();
  for (const f of schedules) {
    insert.run(`sch-${f.key}`, f.key, f.name, f.cron, f.prompt, f.enabled ? 1 : 0, f.enabled ? nextAt({ kind: 'cron', cron: f.cron, at: null }, now, timezone)?.toISOString() ?? null : null, stamp, stamp);
    const row = current.get(f.key) as { id: string; prompt: string } | undefined;
    if (row && row.prompt !== f.prompt && OLD_FACTORY_PROMPTS[f.key]?.includes(sha256(row.prompt))) refresh.run(f.prompt, stamp, row.id);
  }
  // 出厂文件里删掉的（「关注的事」被每小时一拍的「看到的」取代）：没改过的关掉，不删行。
  // key 一并清空，它从此算主人自己的一条：他再打开，下次启动不会又被关掉。
  const retire = ledger.db.prepare('UPDATE schedules SET enabled=0, next_at=NULL, key=NULL, updated_at=? WHERE id=?');
  for (const [key, hashes] of Object.entries(OLD_FACTORY_PROMPTS)) {
    if (schedules.some((f) => f.key === key)) continue;
    const row = current.get(key) as { id: string; prompt: string } | undefined;
    if (row && hashes.includes(sha256(row.prompt))) retire.run(stamp, row.id);
  }
}

export function getSchedule(ledger: Ledger, id: string): Schedule | undefined {
  const r = ledger.db.prepare('SELECT * FROM schedules WHERE id=? AND deleted_at IS NULL').get(id) as Row | undefined;
  return r && toSchedule(r);
}

export function listSchedules(ledger: Ledger): Schedule[] {
  return (ledger.db.prepare('SELECT * FROM schedules WHERE deleted_at IS NULL ORDER BY created_at, rowid').all() as Row[]).map(toSchedule);
}

export function findByName(ledger: Ledger, name: string): Schedule | undefined {
  const r = ledger.db.prepare('SELECT * FROM schedules WHERE name=? AND deleted_at IS NULL').get(name) as Row | undefined;
  return r && toSchedule(r);
}

// bot 不在岗（退役、归档）时它的定时算睡着：不到点、看板不列，行不动，恢复后照 next_at 接着算。
const AWAKE = "(conv IS NULL OR EXISTS (SELECT 1 FROM conversations c JOIN bots b ON b.id=c.bot_id WHERE c.id=schedules.conv AND b.status='live'))";

export function dueSchedules(ledger: Ledger, now: Date): Schedule[] {
  return (ledger.db.prepare(`SELECT * FROM schedules WHERE enabled=1 AND deleted_at IS NULL AND next_at IS NOT NULL AND next_at<=? AND ${AWAKE} ORDER BY next_at`).all(now.toISOString()) as Row[]).map(toSchedule);
}

/** conv 是 bot 那条对话，到点在那里起一轮；null 在主线。 */
export function createSchedule(ledger: Ledger, s: { name: string; kind: 'cron' | 'once'; cron: string | null; at: string | null; prompt: string; next_at: string | null; conv?: string | null }, now: Date): Schedule {
  const id = newId('sch'); const stamp = now.toISOString();
  ledger.db.prepare('INSERT INTO schedules (id,name,kind,cron,at,prompt,enabled,next_at,created_at,updated_at,conv) VALUES (?,?,?,?,?,?,1,?,?,?,?)').run(id, s.name, s.kind, s.cron, s.at, s.prompt, s.next_at, stamp, stamp, s.conv ?? null);
  return getSchedule(ledger, id) as Schedule;
}

export function updateSchedule(ledger: Ledger, id: string, patch: { enabled?: boolean; prompt?: string; next_at?: string | null }, now: Date): void {
  const sets: string[] = ['updated_at=?']; const args: (string | number | null)[] = [now.toISOString()];
  if (patch.enabled !== undefined) { sets.push('enabled=?'); args.push(patch.enabled ? 1 : 0); }
  if (patch.prompt !== undefined) { sets.push('prompt=?'); args.push(patch.prompt); }
  if (patch.next_at !== undefined) { sets.push('next_at=?'); args.push(patch.next_at); }
  ledger.db.prepare(`UPDATE schedules SET ${sets.join(',')} WHERE id=?`).run(...args, id);
}

export function deleteSchedule(ledger: Ledger, id: string, now: Date): void {
  ledger.db.prepare('UPDATE schedules SET deleted_at=?, updated_at=? WHERE id=?').run(now.toISOString(), now.toISOString(), id);
}

export function insertRun(ledger: Ledger, r: { scheduleId: string; dueAt: Date; status: ScheduleRunStatus; lateMs: number; startedAt?: Date; note?: string }): string {
  const id = newId('run');
  ledger.db.prepare('INSERT INTO schedule_runs (id,schedule_id,due_at,started_at,ended_at,status,late_ms,note) VALUES (?,?,?,?,?,?,?,?)')
    .run(id, r.scheduleId, r.dueAt.toISOString(), r.startedAt?.toISOString() ?? null, r.status === 'skipped' ? (r.startedAt ?? r.dueAt).toISOString() : null, r.status, r.lateMs, r.note ?? null);
  return id;
}

/** 记了要跑、来话没收成的（写盘失败、崩在中间）记成失败，不再重跑。返回是哪几条定时的。 */
export function failUnstarted(ledger: Ledger, now: Date): string[] {
  return ledger.db.prepare("UPDATE schedule_runs SET status='failed',ended_at=?,note='到点时没起成' WHERE status='running' AND inbound_id IS NULL RETURNING schedule_id").pluck().all(now.toISOString()) as string[];
}

/** 这些 inbound 对应的、还没定下来的运行：失败的来话会留着重试，结果以最后一轮为准。 */
export function runsForInbound(ledger: Ledger, inboundIds: string[]): { id: string; schedule_id: string }[] {
  const q = ledger.db.prepare("SELECT id,schedule_id FROM schedule_runs WHERE inbound_id=? AND status IN ('running','failed')");
  return inboundIds.flatMap((id) => { const r = q.get(id) as { id: string; schedule_id: string } | undefined; return r ? [r] : []; });
}

export function view(ledger: Ledger, s: Schedule): ScheduleView {
  const recent = ledger.db.prepare('SELECT * FROM schedule_runs WHERE schedule_id=? ORDER BY due_at DESC, rowid DESC LIMIT 7').all(s.id) as RunRow[];
  const runs = recent.reverse().map((r): ScheduleRun => ({
    id: r.id, schedule_id: r.schedule_id, due_at: r.due_at, started_at: r.started_at, ended_at: r.ended_at,
    status: r.status, late_ms: r.late_ms, turn_id: r.turn_id, inbound_id: r.inbound_id, note: r.note,
  }));
  return { ...s, runs };
}

/** 看板列表：已删的、已经响过的一次性、bot 不在岗的不列。 */
export function listViews(ledger: Ledger): ScheduleView[] {
  return (ledger.db.prepare(`SELECT * FROM schedules WHERE deleted_at IS NULL AND ${AWAKE} ORDER BY created_at, rowid`).all() as Row[]).map(toSchedule)
    .filter((s) => !(s.kind === 'once' && !s.enabled && ledger.db.prepare("SELECT 1 FROM schedule_runs WHERE schedule_id=? AND status<>'running' LIMIT 1").get(s.id)))
    .map((s) => view(ledger, s));
}
