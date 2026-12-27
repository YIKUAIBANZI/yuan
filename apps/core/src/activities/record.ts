import { MAIN_CONV, type CoreEvent } from '@yuan/shared';
import type Database from 'better-sqlite3';
import type { Bot } from '../bots/store.ts';
import type { Inbound, Ledger } from '../ledger/db.ts';
import type { TurnOutcome } from '../agent/types.ts';
import { activate, live, propose } from '../versions/index.ts';
import { firstSentence } from './text.ts';
import { linkedTickets } from './tickets.ts';

// 活动日志的账：开轮认出这是哪件事，收尾写下结果的第一句。别的都从轮次、步骤、票现算（view.ts）。

/** 这条对话里的事记在谁名下：元的主线，或某个 bot 的那条对话，旁聊跟着父对话走。直连对话没有活动日志，是 null。 */
export function ownerConv(db: Database.Database, conv: string | null | undefined): string | null {
  if (conv === null || conv === undefined || conv === MAIN_CONV) return MAIN_CONV;
  const row = db.prepare(`SELECT c.kind,c.parent_id,p.kind AS parent_kind FROM conversations c LEFT JOIN conversations p ON p.id=c.parent_id WHERE c.id=?`)
    .get(conv) as { kind: string; parent_id: string | null; parent_kind: string | null } | undefined;
  if (row?.kind === 'bot') return conv;
  if (row?.kind !== 'side') return null;
  return row.parent_id === MAIN_CONV ? MAIN_CONV : row.parent_kind === 'bot' ? row.parent_id : null;
}

/** 这一轮所在的那条活动日志变了，告诉开着它的看板。 */
export function activityChanged(ledger: Ledger, emit: (event: CoreEvent) => void, turnId: string): void {
  const turn = ledger.db.prepare('SELECT conv FROM turns WHERE id=?').get(turnId) as { conv: string | null } | undefined;
  const conv = turn && ownerConv(ledger.db, turn.conv);
  if (conv) emit({ type: 'activities.changed', data: { conv } });
}

/** 岗位说明此刻是第几版；和上次记的不一样就记一版新的。 */
export function roleVersion(ledger: Ledger, bot: Bot): number {
  const artifact = `bot:${bot.id}:role` as const;
  const now = live(ledger, artifact);
  if (now?.body === bot.role) return now.version;
  const version = propose(ledger, { artifact, body: bot.role, author: 'owner', reason: '岗位说明变了' });
  activate(ledger, artifact, version, 'live');
  return version;
}

type Opened = { id: string; conv?: string | undefined; bot?: Bot | undefined; workId?: string | undefined; batch: Inbound[] };

/** 在开轮那笔事务里调，来话要先标好轮号。标题和结果都只写在头一轮那行上。 */
export function openActivity(ledger: Ledger, turn: Opened): void {
  const root = rootOf(ledger, turn);
  // 头一轮可能是有这张表以前的：补一行，好写结果。
  if (root !== turn.id) ledger.db.prepare('INSERT OR IGNORE INTO activities (turn_id,root_id) VALUES (?,?)').run(root, root);
  // 没成的那轮重跑时还是这个号：标题照用，上次的失败原因不留。
  ledger.db.prepare('INSERT INTO activities (turn_id,root_id,role_version) VALUES (?,?,?) ON CONFLICT(turn_id) DO UPDATE SET root_id=excluded.root_id,role_version=excluded.role_version,result=NULL')
    .run(turn.id, root, turn.bot ? roleVersion(ledger, turn.bot) : null);
}

/** 同一件事的头一轮。主人的话、定时、到岗都是新的一件；工人汇报、专岗交回、清单叫醒并进派出那张票的那一轮。 */
function rootOf(ledger: Ledger, turn: Opened): string {
  const { db } = ledger;
  if (turn.batch.some((b) => b.source === 'chat' || b.source === 'schedule' || b.source === 'opener')) return turn.id;
  const first = turn.workId !== undefined
    ? (db.prepare('SELECT turn_id FROM inbound WHERE id=?').get(`assign:${turn.workId}`) as { turn_id: string | null } | undefined)?.turn_id
    : linkedTickets(db, turn.batch.flatMap((b) => ticketsIn(db, b))).find((t) => t.turn !== null)?.turn;
  const found = first && db.prepare('SELECT t.conv,COALESCE(a.root_id,t.id) AS root FROM turns t LEFT JOIN activities a ON a.turn_id=t.id WHERE t.id=?').get(first) as { conv: string | null; root: string } | undefined;
  return found && ownerConv(db, found.conv) === ownerConv(db, turn.conv) ? found.root : turn.id;
}

/** 这条来话说的是哪几张票；工人汇报一条可能带几张。 */
function ticketsIn(db: Database.Database, inbound: Inbound): string[] {
  if (inbound.source !== 'report') return inbound.ticket_id ? [inbound.ticket_id] : [];
  return db.prepare('SELECT DISTINCT r.ticket_id FROM report_batches b JOIN json_each(b.fact_ids) f JOIN report_facts r ON r.id=f.value WHERE b.inbound_id=?').pluck().all(inbound.id) as string[];
}

/** 收尾：结果先用代码写的那句。没出声、被停的没有新话，留着原来的。这一轮没记账（直连对话、模板汇报）回 false。 */
export function closeActivity(ledger: Ledger, turnId: string, outcome: TurnOutcome, text: string | null): boolean {
  const row = ledger.db.prepare('SELECT root_id FROM activities WHERE turn_id=?').get(turnId) as { root_id: string } | undefined;
  if (!row) return false;
  const said = outcome === 'silent' || outcome === 'stopped' ? null : text === null ? (outcome === 'interrupted' ? '元重启，断在半路' : null) : firstSentence(text);
  if (said !== null) ledger.db.prepare('UPDATE activities SET result=? WHERE turn_id=?').run(said, row.root_id);
  return true;
}
