import type { ArchiveEvent, EventBase } from './index.ts';

export type RedactionHit = { kind: string; length: number; tailHash: string };
export type MemoryChange = EventBase & {
  type: 'memory_change'; actor: 'yuan' | 'banz'; file: string; item_ids: string[];
  commit: string; src_event_ids: string[];
};
export type Tombstone = EventBase & {
  type: 'tombstone'; actor: 'banz'; tombstone_id: string; at: string; requested_by: 'banz';
  confirmation: { method: 'session_nonce'; session_hash: string; nonce: string };
  scope: { archive_lines: number; memory_items: number; thread_cards: number };
};
export type ArchiveLine = ArchiveEvent | MemoryChange | Tombstone;
export type MemoryStatus = 'stated' | 'confirmed' | 'proposed' | 'clue' | 'external' | `superseded→${string}`;
export type MemoryOp =
  | { type: 'add'; id?: string; section: string; status: MemoryStatus; text: string; src: string[]; at: string }
  | { type: 'update'; id: string; text?: string; status?: MemoryStatus; src?: string[] }
  | { type: 'supersede'; id: string; by: string }
  | { type: 'backfill_id'; lineIndex: number; id?: string };
export type MemorySnapshot = { text: string; hash: string };
export type MemoryEditMeta = { by: 'yuan' | 'banz'; message: string; srcEventIds: string[]; opId?: string };
export type MemoryEdit = MemoryEditMeta & { file: string; baseHash: string; ops: MemoryOp[] };
export type MemoryEditResult = { commit: string; itemIds: string[]; file?: string };

export type MemoryBatchEdit = { file: string; baseHash: string; ops: MemoryOp[]; srcEventIds?: string[] };
export type ConsolidationRun = {
  id: string; device_id: string; day: string; variant: 'purpose' | 'verify'; model: string;
  from_seq: number; to_seq: number; event_ids: string[]; started_at: string; finished_at: string;
};
export type MemoryBatchMeta = MemoryEditMeta & { run?: ConsolidationRun; checks?: { file: string; hash: string }[] };

/** 看板记忆页（ui.md 第 8 节）：档案和偏好逐条列出，每条带最近一处出处的原话。 */
export type MemorySource = { event_id: string; text: string; occurred_at: string; via: string | null };
export type MemoryEntry = {
  /** 条目 id；手改的没有 id 的行用「文件名:行号」。 */
  id: string;
  text: string;
  section: string;
  /** superseded 的不列，所以只有这几种；没标状态的手改行是 null。 */
  status: 'stated' | 'confirmed' | 'proposed' | 'clue' | 'external' | null;
  /** 最近一处还在的出处；没有出处（手改的）是 null。 */
  source: MemorySource | null;
  /** 有出处但原话都已经被忘掉。 */
  source_gone: boolean;
};
export type MemoryListResponse = { profile: MemoryEntry[]; preferences: MemoryEntry[] };
/** GET /api/memory/file?file=profile.md：一份记忆的原文和 hash，hash 给 POST /api/memory/edit 当 base_hash。 */
export type MemoryFileResponse = { text: string; hash: string };
