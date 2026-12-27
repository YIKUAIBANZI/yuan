// 定时任务：名字、时间（cron 或一次性，按 core 的时区）、提示词、开关。
export type ScheduleKind = 'cron' | 'once';
export type Schedule = {
  recent_id?: string | null;
  purpose?: 'task' | 'reminder';
  id: string;
  key: string | null; // 出厂任务的 key（morning、evening），自建的为 null
  name: string;
  kind: ScheduleKind;
  cron: string | null;
  at: string | null; // 一次性的时刻，ISO
  prompt: string;
  enabled: boolean;
  /** 到点在哪条对话里起一轮（bot 的对话）；null 是元的主线。 */
  conv: string | null;
  created_at: string;
  updated_at: string;
  next_at: string | null;
};
export type ScheduleRunStatus = 'running' | 'sent' | 'silent' | 'failed' | 'skipped';
export type ScheduleRun = {
  id: string;
  schedule_id: string;
  due_at: string;
  started_at: string | null;
  ended_at: string | null;
  status: ScheduleRunStatus;
  late_ms: number;
  turn_id: string | null;
  /** 到点时落盘的那句提示词的事件号；看板拿它跳回这一次的回复。 */
  inbound_id: string | null;
  note: string | null;
};
// runs 是最近 7 次，老的在前。分组和「下次时间」的写法前端按 now 现算（schedule-text.ts）。
// 响过的一次性提醒不再列出。
export type ScheduleView = Schedule & { runs: ScheduleRun[] };
export type SchedulesResponse = { schedules: ScheduleView[] };
export type ScheduleStreamEvent = { type: 'schedule.updated'; data: ScheduleView };
