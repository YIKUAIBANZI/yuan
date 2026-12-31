import { onTaskPanelUpdated } from './task-panel-events.ts';
import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { panelKey, type PanelRef, type PanelSnapshot, type PanelItem } from '@yuan/shared';
import type { BoardRead } from './task-thread.tsx';
import { Icon } from './icon.tsx';
import { TaskPanelMenu, type MenuAnchor } from './task-panel-menu.tsx';
import type { PanelAction } from './task-panel-actions.ts';
import { readPanelFolds, writePanelFold } from './task-panel-state.ts';

type PanelState = { snapshot: PanelSnapshot | null; mutate: (path: string, body: unknown, method?: string) => Promise<void> };
const PanelContext = createContext<PanelState | null>(null);
export const useTaskPanel = () => useContext(PanelContext);
/** onItems：哪些被置顶、收起了，外面数「等你」要用。 */
export function TaskPanelProvider({ read, onItems, children }: { read: BoardRead; onItems: (items: PanelItem[]) => void; children: ReactNode }) {
  const [snapshot,setSnapshot] = useState<PanelSnapshot | null>(null); const [error,setError] = useState('');
  const current = useRef(snapshot);
  const merge = useCallback((next: PanelSnapshot) => { if (!current.current || next.namespace !== current.current.namespace || next.rev >= current.current.rev) { current.current = next; setSnapshot(next); onItems(next.items); } },[onItems]);
  const refresh = useCallback(async () => { const r = await read('/api/task-panel'); if (!r.ok) throw new Error('任务顺序读取失败'); merge(await r.json() as PanelSnapshot);setError(''); },[read,merge]);
  useEffect(() => {
    void refresh().catch((e: Error) => setError(e.message));
    return onTaskPanelUpdated(data => { if (data) merge(data);else void refresh().catch((e: Error) => setError(e.message)); });
  },[refresh,merge]);
  const mutate = async (path: string, body: unknown, method = 'POST') => {
    setError('');
    const r = await read(`/api/task-panel${path}`,{ method, headers: { 'content-type': 'application/json' },body: JSON.stringify({ ...(body as object),expectedRev: current.current?.rev ?? -1 }) });
    const value = await r.json() as PanelSnapshot & { error?: string; snapshot?: PanelSnapshot };
    if (value.snapshot) merge(value.snapshot);
    if (!r.ok) throw new Error(value.error ?? '操作失败，请重试');
    merge(value);
  };
  return <PanelContext value={{ snapshot,mutate }}>{error && <p role="alert" className="form-error">{error}</p>}{children}</PanelContext>;
}
export function usePanelFolds() {
  const panel = useTaskPanel(); const namespace = panel?.snapshot?.namespace ?? 'unpaired';
  const [state,setState] = useState(() => ({ namespace,folds: readPanelFolds(namespace) }));
  const folds = state.namespace === namespace ? state.folds : readPanelFolds(namespace);
  const toggle = (key: string, fallback: boolean) => setState({ namespace,folds: writePanelFold(namespace,key,!(folds[key] ?? fallback),folds) });
  return { folds,toggle };
}
/** 这件事本身的动作，加上置顶和「从列表移除」。 */
export function useItemActions(item: PanelRef, own: PanelAction[], removable: boolean) {
  const panel = useTaskPanel(); const metadata = panel?.snapshot?.items.find(i => panelKey(i) === panelKey(item));
  const pinned = metadata?.pinned ?? false;
  const actions: PanelAction[] = panel ? [...own,
    { id: 'pin', label: pinned ? '取消置顶' : '置顶', icon: pinned ? 'unpin' : 'pin', group: 'keep', run: () => panel.mutate(`/items/${item.kind}/${encodeURIComponent(item.id)}`,{ pinned: !pinned },'PATCH') },
    ...removable ? [{ id: 'remove', label: '从列表移除', icon: 'remove' as const, group: 'end' as const, run: () => panel.mutate('/drop',{ item }) }] : [],
  ] : own;
  return { actions, pending: panel?.snapshot?.drops.find(d => panelKey(d) === panelKey(item)), undo: (op: string) => panel?.mutate(`/drop/${op}/undo`,{}) };
}
/** 详情页头的 ⋯：和列表右键同一个菜单。 */
export function PanelMore({ item, actions: own, removable }: { item: PanelRef; actions: PanelAction[]; removable: boolean }) {
  const { actions } = useItemActions(item, own, removable);
  const [anchor, setAnchor] = useState<MenuAnchor | null>(null);
  return <>
    <button type="button" className="icon-btn panel-more" aria-label="更多任务操作" title="更多" aria-haspopup="menu" aria-expanded={anchor !== null}
      // 开着时再点是收起：外面那层监听先关掉它，这一下不再打开。
      onPointerDown={e => { if (anchor) e.stopPropagation(); }}
      onClick={e => { const rect = e.currentTarget.getBoundingClientRect(); setAnchor(anchor ? null : { x: rect.left, y: rect.bottom + 4, trigger: e.currentTarget }); }}><Icon name="more" /></button>
    {anchor && <TaskPanelMenu anchor={anchor} actions={actions} close={() => setAnchor(null)} />}
  </>;
}
export function PendingDrop({ op, undo, label = '已从列表移除' }: { op: string; undo: (op: string) => unknown; label?: string }) {
  const [error,setError] = useState('');
  return <div className="panel-pending-drop" role="status"><span>{label}</span><button type="button" className="link-btn link-accent" onClick={async () => { setError(''); try { await undo(op); } catch(e) { setError(e instanceof Error ? e.message : '请重试'); } }}>撤销</button>{error && <span role="alert">{error}</span>}</div>;
}
export function usePanelMenu() {
  const [anchor,setAnchor] = useState<MenuAnchor | null>(null);
  return { anchor,setAnchor, handlers: {
    onContextMenu: (e: React.MouseEvent<HTMLElement>) => {
      if ((e.target as HTMLElement).closest('a,input,textarea,[contenteditable="true"],img')) return;
      e.preventDefault();e.stopPropagation(); setAnchor({ x: e.clientX,y: e.clientY,trigger: e.currentTarget.querySelector<HTMLElement>('.ws-row') ?? e.currentTarget });
    },
    onKeyDown: (e: React.KeyboardEvent<HTMLElement>) => { if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) { e.preventDefault();e.stopPropagation(); const rect = e.currentTarget.getBoundingClientRect();setAnchor({ x:rect.left,y:rect.bottom,trigger:e.target as HTMLElement }); } },
  } };
}
