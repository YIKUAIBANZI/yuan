import type { Inbound, Ledger } from '../ledger/db.ts';
import { attentionMinutes, emptyAttention, type AttentionKind, type AttentionRaw } from './weights.ts';
import { NEGATIVE, signal } from '../feedback/index.ts';
import { sweepWaits } from './waits.ts';
import { sweepRecents } from '../recents/store.ts';

// episode：主人想办成的一件事。来话到达时归属，轮次、任务、注意力都挂在它上面。

const NEW_TOPIC_GAP_MS = 2 * 3_600_000;
const IDLE_CLOSE_MS = 7 * 24 * 3_600_000;

/** 这些工具只是元在想、在记、在查自己的任务；别的工具都算元替主人动手了。 */
export const NON_WORK_TOOLS = new Set(['read_memory', 'recall', 'remember', 'consolidate_now', 'propose_forget', 'skill', 'propose_skill', 'list_tasks', 'get_task', 'wait_owner', 'list_waits', 'settle_wait', 'list_learned', 'undo_learned', 'jot', 'read_activity']);

type Row = Inbound & { seq: number; episode_id: string | null };

const norm = (s: string) => s.replace(/\s+/g, '').toLowerCase();
// 来话的时间带时区偏移（+08:00），账本里按字符串比区间；自己这两张表统一存 UTC。
const utc = (at: string) => new Date(at).toISOString();

function openOrNull(ledger: Ledger, id: string | null | undefined): string | null {
  return id && ledger.db.prepare("SELECT 1 FROM episodes WHERE id=? AND status='open'").get(id) ? id : null;
}

export function ticketEpisode(ledger: Ledger, ticketId: string): string | null {
  return (ledger.db.prepare('SELECT episode_id FROM tickets WHERE id=?').get(ticketId) as { episode_id: string | null } | undefined)?.episode_id ?? null;
}

/** 主人一句话归到哪件事；写进 inbound.episode_id。 */
export function assignEpisode(ledger: Ledger, inboundId: string): string {
  const db = ledger.db;
  const msg = db.prepare('SELECT rowid AS seq,* FROM inbound WHERE id=?').get(inboundId) as Row;
  const id = aboutTicket(ledger, msg) ?? continued(ledger, msg) ?? openNew(ledger, msg);
  db.prepare('UPDATE inbound SET episode_id=? WHERE id=?').run(id, inboundId);
  return id;
}

// 在任务线程里说的，或者提到了任务标题（主人看到的任务就是标题）——算那个任务那件事。
function aboutTicket(ledger: Ledger, msg: Row): string | null {
  if (msg.thread_id?.startsWith('thr-tkt-')) {
    const inThread = openOrNull(ledger, ticketEpisode(ledger, msg.thread_id.slice('thr-'.length)));
    if (inThread) return inThread;
  }
  const text = norm(msg.body);
  const tickets = ledger.db.prepare("SELECT t.title,t.episode_id FROM tickets t JOIN episodes e ON e.id=t.episode_id WHERE e.status='open' ORDER BY t.rowid DESC").all() as { title: string; episode_id: string }[];
  return tickets.find((t) => norm(t.title) && text.includes(norm(t.title)))?.episode_id ?? null;
}

// 离上一句不到两小时就是接着聊：跟上一句同一件事，那件事收了就挂最近还开着的。
function continued(ledger: Ledger, msg: Row): string | null {
  const db = ledger.db;
  const prev = db.prepare("SELECT created_at,episode_id FROM inbound WHERE source='chat' AND rowid<? ORDER BY rowid DESC LIMIT 1").get(msg.seq) as { created_at: string; episode_id: string | null } | undefined;
  if (!prev || Date.parse(msg.created_at) - Date.parse(prev.created_at) >= NEW_TOPIC_GAP_MS) return null;
  return openOrNull(ledger, prev.episode_id)
    ?? (db.prepare("SELECT id FROM episodes WHERE status='open' ORDER BY opened_at DESC, rowid DESC LIMIT 1").get() as { id: string } | undefined)?.id ?? null;
}

function openNew(ledger: Ledger, msg: Row): string {
  const id = `ep-${msg.id}`;
  const first = msg.body.split(/[。！？!?\n]/).map((s) => s.trim()).find(Boolean) ?? '';
  ledger.db.prepare("INSERT OR IGNORE INTO episodes (id,title,status,opened_at,first_inbound) VALUES (?,?,'open',?,?)")
    .run(id, [...first].slice(0, 30).join(''), utc(msg.created_at), msg.id);
  return id;
}

/** 工人事实、汇报这类非主人的来话：跟着任务走。 */
export function inboundEpisode(ledger: Ledger, inboundId: string): string | null {
  const row = ledger.db.prepare(`SELECT COALESCE(
    (SELECT i.episode_id FROM inbound i WHERE i.id=?),
    (SELECT t.episode_id FROM inbound i JOIN tickets t ON t.id=i.ticket_id WHERE i.id=?),
    (SELECT t.episode_id FROM report_batches b, json_each(b.fact_ids) f JOIN report_facts r ON r.id=f.value JOIN tickets t ON t.id=r.ticket_id
      WHERE b.inbound_id=? AND t.episode_id IS NOT NULL ORDER BY r.id LIMIT 1)) AS id`).get(inboundId, inboundId, inboundId) as { id: string | null };
  return row.id;
}

/** 一轮属于哪件事：聊天看主人那句，定时不算，工人和汇报跟着任务。 */
export function batchEpisode(ledger: Ledger, batch: Inbound[]): string | null {
  const chat = batch.find((b) => b.source === 'chat');
  if (chat) return chat.episode_id ?? assignEpisode(ledger, chat.id);
  const first = batch[0];
  if (!first || first.source === 'schedule') return null;
  return inboundEpisode(ledger, first.id);
}

/** 汇报和代码直接回的话没有 turns 行，从 turn id 里的来话查。 */
export function turnEpisode(ledger: Ledger, turnId: string | null): string | null {
  if (!turnId) return null;
  const row = ledger.db.prepare('SELECT COALESCE((SELECT episode_id FROM turns WHERE id=?),(SELECT episode_id FROM inbound WHERE id=?)) AS id')
    .get(turnId, turnId.replace(/^turn-/, '')) as { id: string | null };
  return row.id;
}

/** 一件事里元真动手了（派工、搜、读写文件……）：升到 work，不再降回 chat。 */
export function markWork(ledger: Ledger, episodeId: string | null): void {
  if (episodeId) ledger.db.prepare("UPDATE episodes SET lane='work' WHERE id=?").run(episodeId);
}

/** 任务归到派它那一轮的 episode。 */
export function attachTicket(ledger: Ledger, ticketId: string, turnId: string): void {
  const episodeId = turnEpisode(ledger, turnId);
  ledger.db.prepare('UPDATE tickets SET episode_id=? WHERE id=?').run(episodeId, ticketId);
  markWork(ledger, episodeId);
}

export function recordAttention(ledger: Ledger, e: { episodeId: string | null; kind: AttentionKind; units: number; via: string; ref?: string | null; at?: string }): void {
  ledger.db.prepare('INSERT INTO attention_events (episode_id,kind,units,via,ref,at) VALUES (?,?,?,?,?,?)')
    .run(e.episodeId, e.kind, e.units, e.via, e.ref ?? null, e.at ? utc(e.at) : new Date().toISOString());
}

export const chars = (text: string) => [...text].length;

/** 看板上报的一次阅读。同一轮只算一次；已经发到渠道算过 read 的不重复算；装上计量之前的旧话不算。 */
export function recordView(ledger: Ledger, turnId: string, units: number): boolean {
  const db = ledger.db;
  const seen = db.prepare("SELECT 1 FROM attention_events WHERE (kind='view' AND ref=?) OR (kind='read' AND ref=?)").get(turnId, `send:${turnId}`);
  const turn = db.prepare('SELECT COALESCE((SELECT started_at FROM turns WHERE id=?),(SELECT created_at FROM inbound WHERE id=?)) AS at').get(turnId, turnId.replace(/^turn-/, '')) as { at: string | null };
  const since = (db.prepare('SELECT MIN(at) AS at FROM attention_events').get() as { at: string | null }).at;
  if (seen || !turn.at || !since || Date.parse(turn.at) < Date.parse(since)) return false;
  recordAttention(ledger, { episodeId: turnEpisode(ledger, turnId), kind: 'view', units, via: 'web', ref: turnId });
  return true;
}

export function attention(ledger: Ledger, episodeId: string): { minutes: number; raw: AttentionRaw } {
  const raw = emptyAttention();
  for (const r of ledger.db.prepare('SELECT kind,SUM(units) AS units FROM attention_events WHERE episode_id=? GROUP BY kind').all(episodeId) as { kind: AttentionKind; units: number }[]) raw[r.kind] = r.units;
  return { minutes: attentionMinutes(raw), raw };
}

type Ticket = { status: string; outcome: string | null; accepted_at: string | null };

/** 每小时一拍：任务都验收了算 accepted；取消了又没别的在做算 abandoned；七天没动静，全办完了的看期间有没有负面信号，没交或还有票没走完算 timeout。 */
export function sweepEpisodes(ledger: Ledger, now: Date): void {
  const db = ledger.db;
  const close = db.prepare("UPDATE episodes SET status=?,closed_at=? WHERE id=? AND status='open'");
  const at = now.toISOString();
  for (const { id, opened_at } of db.prepare("SELECT id,opened_at FROM episodes WHERE status='open'").all() as { id: string; opened_at: string }[]) {
    const tickets = db.prepare('SELECT status,outcome,accepted_at FROM tickets WHERE episode_id=?').all(id) as Ticket[];
    const delivered = tickets.length
      ? tickets.some((t) => t.status === 'ended' && (t.outcome === 'done' || t.outcome === 'end'))
      : db.prepare("SELECT 1 FROM turns WHERE episode_id=? AND status='replied'").get(id) !== undefined;
    if (tickets.length && tickets.every((t) => t.accepted_at)) { close.run('accepted', at, id); continue; }
    if (!delivered && tickets.some((t) => t.outcome === 'cancelled') && tickets.every((t) => t.status === 'ended')) { close.run('abandoned', at, id); continue; }
    // 各处时间的写法不一样（来话带时区偏移，别的是 UTC），解析成毫秒再比。
    const stamps = db.prepare(`SELECT ? AS x UNION ALL SELECT MAX(at) FROM attention_events WHERE episode_id=?
      UNION ALL SELECT MAX(COALESCE(ended_at,started_at)) FROM turns WHERE episode_id=?
      UNION ALL SELECT MAX(updated_at) FROM tickets WHERE episode_id=?
      UNION ALL SELECT MAX(created_at) FROM inbound WHERE episode_id=?
      UNION ALL SELECT snooze_until FROM waits WHERE episode_id=? AND status='open'`).all(opened_at, id, id, id, id, id) as { x: string | null }[];
    const last = Math.max(...stamps.flatMap((r) => (r.x ? [Date.parse(r.x)] : [])));
    if (now.getTime() - last < IDLE_CLOSE_MS) continue;
    // 有票没走完或还在等主人回话，这件事就没办成，别的票交了结果也不能当沉默接受。
    const unfinished = tickets.some((t) => t.status !== 'ended')
      || db.prepare("SELECT 1 FROM waits WHERE episode_id=? AND status='open'").get(id) !== undefined;
    if (!delivered || unfinished) { close.run('timeout', at, id); continue; }
    silentClose(ledger, id, tickets.length > 0, at);
  }
  sweepWaits(ledger, now);
  sweepRecents(ledger, now);
}

// 交了结果之后主人没说不好（没拒、没取消、没撤、没重开、没改）就是接受了；说过就是放弃了。
function silentClose(ledger: Ledger, id: string, hasTickets: boolean, at: string): void {
  const db = ledger.db;
  const last = (hasTickets
    ? db.prepare("SELECT id,updated_at AS at FROM tickets WHERE episode_id=? AND status='ended' AND outcome IN ('done','end') ORDER BY updated_at DESC, rowid DESC LIMIT 1").get(id)
    : db.prepare("SELECT id,COALESCE(ended_at,started_at) AS at FROM turns WHERE episode_id=? AND status='replied' ORDER BY at DESC, rowid DESC LIMIT 1").get(id)) as { id: string; at: string };
  const negative = db.prepare(`SELECT 1 FROM feedback WHERE episode_id=? AND at>=? AND signal IN (${NEGATIVE.map(() => '?').join(',')})`).get(id, last.at, ...NEGATIVE);
  db.transaction(() => {
    db.prepare("UPDATE episodes SET status=?,closed_at=? WHERE id=? AND status='open'").run(negative ? 'abandoned' : 'accepted', at, id);
    if (!negative) signal(ledger, { episodeId: id, targetKind: hasTickets ? 'result' : 'reply', targetId: last.id, signal: 'accept', detail: 'silent', at });
  })();
}
