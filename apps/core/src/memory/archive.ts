import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { MAIN_CONV, type ArchiveEvent } from '@yuan/shared';
import type { ArchiveLine, MemoryChange, Tombstone } from '@yuan/shared/memory';
import type { ForgetArchiveTombstone } from '@yuan/shared/forget';
export type ReadableArchiveLine = ArchiveLine | ForgetArchiveTombstone;

export function zonedTimestamp(date: Date, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZoneName: 'longOffset',
  }).formatToParts(date);
  const get = (name: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === name)?.value ?? '';
  const offset = get('timeZoneName').replace('GMT', '') || '+00:00';
  return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}:${get('second')}${offset}`;
}

function isEvent(value: unknown): value is ArchiveEvent {
  if (!value || typeof value !== 'object') return false;
  const e = value as Partial<ArchiveEvent>;
  return typeof e.event_id === 'string' && typeof e.device_id === 'string'
    && Number.isSafeInteger(e.device_seq) && (e.device_seq ?? 0) > 0
    && typeof e.occurred_at === 'string' && typeof e.recorded_at === 'string'
    && typeof e.thread_id === 'string' && (e.parent_event_id === null || typeof e.parent_event_id === 'string')
    && (e.channel === undefined || typeof e.channel === 'string')
    && typeof e.text === 'string'
    && ((e.type === 'user_message' && e.actor === 'banz')
      || (e.type === 'task_event' && e.actor === 'worker' && typeof e.ticket_id === 'string')
      || (e.type === 'tool_summary' && e.actor === 'yuan' && typeof e.turn_id === 'string' && typeof e.op_id === 'string')
      || (e.type === 'assistant_message' && e.actor === 'yuan' && typeof e.turn_id === 'string'
        && (e.proactive === undefined || e.proactive === true)
        && (e.splits === undefined || (Array.isArray(e.splits) && e.splits.every((s) => Number.isSafeInteger(s.at) && typeof s.before === 'string')))
        && Array.isArray(e.inbound_ids) && e.inbound_ids.length > 0 && e.inbound_ids.every((id) => typeof id === 'string')));
}
export { isEvent as isConversationEvent };
/** 主人在看板上认、改初识条目的那一下：走定时的渠道名只是为了不进聊天栏，动作是他自己做的。core 发的初识来话是 schedule:intro。 */
export const INTRO_OWNER_CHANNEL = 'schedule:intro:owner';
// 旧流水里这两种都记成 schedule:intro，只能照看板那两句固定的开头分；认下的记忆拿它当出处，不能一概不算。
const OLD_INTRO_OWNER = /^(认了|改成)「/;
// D26① 唯一口径：只有 Banz 的 user_message 算"亲口说"。元的回复、守卫改写、工人与工具摘要都不算；
// 定时来话也记成 user_message，里面是提示词和搜来的网页，同样不算。
export function isBanzSaid(event: { type?: string; actor?: string; channel?: string; text?: string } | undefined): boolean {
  return event?.type === 'user_message' && event.actor === 'banz' && (!event.channel?.startsWith('schedule:') || event.channel === INTRO_OWNER_CHANNEL
    || (event.channel === 'schedule:intro' && OLD_INTRO_OWNER.test(event.text ?? '')));
}

function isArchiveLine(value: unknown): value is ReadableArchiveLine {
  if (isEvent(value)) return true;
  if (!value || typeof value !== 'object') return false;
  const e = value as Partial<MemoryChange & Omit<Tombstone, 'type' | 'actor'>>;
  const strings = (values: unknown): values is string[] => Array.isArray(values) && values.every(v => typeof v === 'string');
  const base = typeof e.event_id === 'string' && typeof e.device_id === 'string'
    && Number.isSafeInteger(e.device_seq) && (e.device_seq ?? 0) > 0
    && typeof e.occurred_at === 'string' && typeof e.recorded_at === 'string'
    && typeof e.thread_id === 'string' && (e.parent_event_id === null || typeof e.parent_event_id === 'string')
    && (e.channel === undefined || typeof e.channel === 'string')
    && typeof e.text === 'string';
  const type = (value as { type?: string }).type;
  return base && ((type === 'memory_change' && (e.actor === 'yuan' || e.actor === 'banz')
    && typeof e.file === 'string' && typeof e.commit === 'string' && strings(e.item_ids) && strings(e.src_event_ids))
    || (type === 'tombstone' && e.actor === 'banz' && typeof e.tombstone_id === 'string' && typeof e.at === 'string'
      && e.requested_by === 'banz' && e.confirmation?.method === 'session_nonce'
      && typeof e.confirmation.session_hash === 'string' && (typeof e.confirmation.nonce === 'string' || 'nonce_hash' in e.confirmation && typeof e.confirmation.nonce_hash === 'string')
      && [e.scope?.archive_lines, e.scope?.memory_items, e.scope?.thread_cards].every(n => Number.isSafeInteger(n) && (n ?? -1) >= 0)));
}

// 一轮对话要读七八次流水，看板每次拉消息也读：按文件记解析结果，只重读变了的那份（平时只追加当天的，forget 原子改名换 inode）。
type FileCache = { key: string; lines: ReadableArchiveLine[]; topSeq: number };
type MergedCache = { keys: string; lines: ReadableArchiveLine[]; events?: ArchiveEvent[]; view?: ArchiveView };
type RootCache = { files: Map<string, FileCache>; merged: Map<string, MergedCache> };
const caches = new Map<string, RootCache>();

/** 最后一句被忘掉时留下的一行：只有用到几号了。别处读流水都不认它，只有接着编号的 Writer 看。 */
export const seqMark = (seq: number) => `${JSON.stringify({ type: 'seq_mark', device_seq: seq })}\n`;
const isSeqMark = (value: unknown): value is { device_seq: number } => (value as { type?: unknown } | null)?.type === 'seq_mark' && Number.isSafeInteger((value as { device_seq?: unknown }).device_seq);

function parseArchiveFile(file: string): Pick<FileCache, 'lines' | 'topSeq'> {
  const lines: ReadableArchiveLine[] = [];
  let topSeq = 0;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    try {
      const value: unknown = JSON.parse(line);
      if (isArchiveLine(value)) lines.push(value);
      // 坏行里的编号不算数。
      if (isArchiveLine(value) || isSeqMark(value)) topSeq = Math.max(topSeq, value.device_seq);
    } catch { /* 崩溃半行保留，读取时跳过。 */ }
  }
  return { lines, topSeq };
}

function archiveCache(dataDir: string, suffix: string): { root: string; cache: RootCache; files: string[]; keys: string[]; parsed: FileCache[] } | undefined {
  const root = join(dataDir, 'archive');
  if (!existsSync(root)) return undefined;
  const files = readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(suffix))
    .map((e) => join(e.parentPath, e.name)).sort();
  let cache = caches.get(root);
  if (!cache) caches.set(root, cache = { files: new Map(), merged: new Map() });
  const keys: string[] = [];
  const parsed: FileCache[] = [];
  for (const file of files) {
    const stat = statSync(file);
    const key = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
    keys.push(`${file}\0${key}`);
    let hit = cache.files.get(file);
    if (hit?.key !== key) cache.files.set(file, hit = { key, ...parseArchiveFile(file) });
    parsed.push(hit);
  }
  const listed = new Set(files);
  for (const file of cache.files.keys()) if (file.endsWith(suffix) && !listed.has(file)) cache.files.delete(file);
  return { root, cache, files, keys, parsed };
}

/** 逐个流水文件的解析结果；key 不变就是文件没动过。 */
export function archiveFiles(dataDir: string): { file: string; key: string; lines: readonly ReadableArchiveLine[] }[] {
  const found = archiveCache(dataDir, '.jsonl');
  return found ? found.files.map((file, i) => ({ file, ...(found.parsed[i] as FileCache) })) : [];
}

const deviceSuffix = (deviceId: string) => `.${encodeURIComponent(deviceId)}.jsonl`;

/** 这台设备用过的最大编号，已经忘掉的也算。 */
export function highestSeq(dataDir: string, deviceId: string): number {
  return Math.max(0, ...(archiveCache(dataDir, deviceSuffix(deviceId))?.parsed ?? []).map((f) => f.topSeq));
}

function mergedArchive(dataDir: string, deviceId?: string): MergedCache | undefined {
  const found = archiveCache(dataDir, deviceId === undefined ? '.jsonl' : deviceSuffix(deviceId));
  if (!found) return undefined;
  const { cache, keys, parsed } = found;
  const joined = keys.join('\n');
  const memo = deviceId === undefined ? '\0' : deviceId;
  const last = cache.merged.get(memo);
  if (last?.keys === joined) return last;
  const lines = parsed.flatMap((f) => f.lines)
    .filter((e) => deviceId === undefined || e.device_id === deviceId)
    .sort((a, b) => a.device_seq - b.device_seq);
  const merged: MergedCache = { keys: joined, lines };
  cache.merged.set(memo, merged);
  return merged;
}

// 返回新数组：调用方会 reverse、sort；事件对象共用，调用方不改字段。
export function readArchiveLines(dataDir: string, deviceId?: string): ReadableArchiveLine[] {
  return mergedArchive(dataDir, deviceId)?.lines.slice() ?? [];
}

export function readArchive(dataDir: string, deviceId: string): ArchiveEvent[] {
  const merged = mergedArchive(dataDir, deviceId);
  if (!merged) return [];
  merged.events ??= merged.lines.filter(isEvent);
  return merged.events.slice();
}


/** 看板聊天栏里的：task_event、tool_summary 只给元当上下文（交给 bot 的 handoff 除外，画成卡）；定时的提示词是给元的。 */
export function inChat(e: ArchiveEvent): boolean {
  return e.type === 'assistant_message' || (e.type === 'user_message' && !e.channel?.startsWith('schedule:')) || (e.type === 'task_event' && e.handoff !== undefined);
}
/** 从同一份解析结果上算出来的几样，流水不变就一直用。返回的数组和表是共用的，别改。 */
export type ArchiveView = {
  events: readonly ArchiveEvent[];
  byId: ReadonlyMap<string, ArchiveEvent>;
  /** 每条对话聊天栏里的话，按 device_seq；主线是 MAIN_CONV。 */
  chat: ReadonlyMap<string, readonly ArchiveEvent[]>;
  /** 回过了的来话。 */
  answered: ReadonlySet<string>;
};
export function archiveView(dataDir: string, deviceId: string): ArchiveView {
  const merged = mergedArchive(dataDir, deviceId);
  if (merged?.view) return merged.view;
  const events = merged ? (merged.events ??= merged.lines.filter(isEvent)) : [];
  const byId = new Map<string, ArchiveEvent>(); const chat = new Map<string, ArchiveEvent[]>(); const answered = new Set<string>();
  for (const e of events) {
    byId.set(e.event_id, e);
    if (e.type === 'assistant_message') for (const id of e.inbound_ids) answered.add(id);
    if (!inChat(e)) continue;
    const list = chat.get(e.conv ?? MAIN_CONV);
    if (list) list.push(e); else chat.set(e.conv ?? MAIN_CONV, [e]);
  }
  const view = { events, byId, chat, answered };
  if (merged) merged.view = view;
  return view;
}
