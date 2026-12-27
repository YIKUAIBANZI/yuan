import type { EventBase } from './index.ts';

export type ForgetCounts = {
  archive_lines: number; memory_items: number; thread_cards: number; backups: number;
  ledger_rows: number; mandates: number; logs: number; files: number;
};
export type ForgetTombstone = {
  tombstone_id: string; at: string; requested_by: 'banz';
  confirmation: { method: 'session_nonce'; session_hash: string; nonce_hash: string };
  scope: Omit<ForgetCounts, 'mandates'>;
};
export type ForgetArchiveTombstone = EventBase & ForgetTombstone & { type: 'tombstone'; actor: 'banz' };
export type ForgetPreview = {
  proposal_id: string; counts: ForgetCounts;
  samples: Record<keyof ForgetCounts, { summary: string; file?: string; line?: number; id?: string; event_id?: string }[]>;
  boundary: string;
};
