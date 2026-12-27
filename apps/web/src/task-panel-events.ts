import type { PanelSnapshot } from '@yuan/shared';
const listeners = new Set<(snapshot?: PanelSnapshot) => void>();
export function onTaskPanelUpdated(listener: (snapshot?: PanelSnapshot) => void): () => void { listeners.add(listener);return () => { listeners.delete(listener); }; }
/** 复用看板唯一 SSE；重连传空值，要求面板重取快照。 */
export function taskPanelUpdated(snapshot?: PanelSnapshot): void { for (const listener of listeners) listener(snapshot); }
