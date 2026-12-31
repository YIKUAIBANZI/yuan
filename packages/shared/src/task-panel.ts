export type PanelRef = { kind: 'task' | 'plan' | 'conversation'; id: string };
export const panelKey = (ref: PanelRef): string => `${ref.kind}:${ref.id}`;
export type PanelItem = PanelRef & { pinned: boolean; dismissed_at: string | null };
export type PanelDrop = PanelRef & { op: string; due_at: number; state: 'pending' | 'undone' | 'committed' };
export type PanelSnapshot = { namespace: string; timezone: string; rev: number; items: PanelItem[]; drops: PanelDrop[] };
export type PanelEntry = PanelRef & { scope: string };
export type PanelStreamEvent = { type: 'task-panel.updated'; data: PanelSnapshot };

const dayFormats = new Map<string, Intl.DateTimeFormat>();
/** 分组使用 core 的主人时区，远端浏览器不以自己的时区重分组。格式器按时区留着：任务页每次重画，每件结束的活都要问一次。 */
export function panelDayKey(at: string | number, timezone: string): string {
  const kept = dayFormats.get(timezone) ?? new Intl.DateTimeFormat('en-CA', { timeZone: timezone });
  dayFormats.set(timezone, kept);
  return kept.format(new Date(at));
}

export type PanelDay = 'today' | 'yesterday' | 'earlier';
export const PANEL_DAYS: readonly (readonly [PanelDay, string])[] = [['today', '今天'], ['yesterday', '昨天'], ['earlier', '更早']];
/** 结束的归到哪一天；不知道什么时候结束的算更早。 */
export function panelDay(at: string | null, now: number, timezone: string): PanelDay {
  if (at === null) return 'earlier';
  const today = panelDayKey(now, timezone);
  const before = new Date(`${today}T00:00:00Z`); before.setUTCDate(before.getUTCDate() - 1);
  const date = panelDayKey(at, timezone);
  return date >= today ? 'today' : date >= before.toISOString().slice(0, 10) ? 'yesterday' : 'earlier';
}
