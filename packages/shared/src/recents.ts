// 浅记（近期的事）：看板只看 live 的，能标办完或不要了。
export type RecentSource = 'owner' | 'yuan' | 'calendar' | 'mail' | 'web' | 'tools';
export type RecentView = {
  id: string; text: string; topic: string | null; on_date: string | null; at_time: string | null; end_date: string | null;
  remind_at: string | null; source: RecentSource;
};
/** 带日子的在前，按日子、钟点从早到晚；没日子的在后，最近提到的在前。 */
export type RecentsResponse = { recents: RecentView[] };

export type RecentKind = 'context' | 'idea' | 'todo' | 'legacy';
export type NotebookEntry = RecentView & {
  image?: string; conv?:string|null; kind: RecentKind; original: string | null; goal: string | null; due_on: string | null;
  review_on: string | null; paused: number; archived_at: string | null; last_mentioned_at: string | null;
  reminded_at: string | null; status: 'live' | 'done' | 'dropped' | 'expired';
  created_at: string; updated_at: string; src_event_ids: string[];
};
export type NotificationView = {
  id: string; recent_id: string | null; name: string; at: string; state: string; source_id: string | null;
};
export type Notebook = { entries: NotebookEntry[]; notifications: NotificationView[]; today: string; timezone: string };
