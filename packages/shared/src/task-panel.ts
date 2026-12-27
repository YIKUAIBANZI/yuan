export type PanelRef = { kind: 'task' | 'plan' | 'conversation'; id: string };
export const panelKey = (ref: PanelRef): string => `${ref.kind}:${ref.id}`;
export type PanelItem = PanelRef & { pinned: boolean; dismissed_at: string | null };
export type PanelDrop = PanelRef & { op: string; due_at: number; state: 'pending' | 'undone' | 'committed' };
export type PanelSnapshot = { namespace: string; timezone: string; rev: number; items: PanelItem[]; drops: PanelDrop[] };
export type PanelEntry = PanelRef & { scope: string };
export type PanelStreamEvent = { type: 'task-panel.updated'; data: PanelSnapshot };

/** 分组使用 core 的主人时区，远端浏览器不以自己的时区重分组。 */
export const panelDayKey = (at: string | number, timezone: string): string => new Intl.DateTimeFormat('en-CA',{ timeZone:timezone }).format(new Date(at));
