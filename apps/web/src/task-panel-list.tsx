import type { ReactElement, ReactNode } from 'react';
import { panelKey, type PanelRef } from '@yuan/shared';
import { PendingDrop, useItemActions, usePanelMenu, useTaskPanel } from './task-panel.tsx';
import { TaskPanelMenu } from './task-panel-menu.tsx';
import type { PanelAction } from './task-panel-actions.ts';

/** removable：结束了的能从列表移除；在跑的先停下。 */
export function PanelRow({ item, actions: own, removable = false, children, className = '' }: { item: PanelRef; actions: PanelAction[]; removable?: boolean; children: ReactNode; className?: string }) {
  const { actions, pending, undo } = useItemActions(item, own, removable); const menu = usePanelMenu();
  return <li className={`panel-item ${className}`} data-panel-item={panelKey(item)} data-menu={menu.anchor ? '' : undefined} {...menu.handlers}>
    <div className="panel-item-head"><div className="panel-item-body">{children}</div></div>
    {/* 列表行不放 ⋯：右键、菜单键和 Shift+F10 打开同一个菜单。 */}
    {menu.anchor && <TaskPanelMenu anchor={menu.anchor} actions={actions} close={() => menu.setAnchor(null)} />}
    {pending && <PendingDrop op={pending.op} undo={undo} />}
  </li>;
}
export type PanelRowElement = ReactElement<{ attrs?: Record<string,string>; item?: PanelRef }>;
export function rowRef(row: PanelRowElement): PanelRef | null {
  if (row.props.item) return row.props.item;
  const attrs = row.props.attrs;
  if (attrs?.['data-row-task']) return { kind: 'task',id: attrs['data-row-task'] };
  if (attrs?.['data-row-plan']) return { kind: 'plan',id: attrs['data-row-plan'] };
  if (attrs?.['data-row-conv']) return { kind: 'conversation',id: attrs['data-row-conv'] };
  return null;
}
/** 一组行：置顶的只进置顶组，移除的不显示；顺序就是传进来的顺序。 */
export function PanelList({ rows,pinned = false }: { rows: ReactNode[]; pinned?: boolean }) {
  const panel = useTaskPanel();
  const meta = new Map(panel?.snapshot?.items.map(i => [panelKey(i),i]));
  const visible = rows.filter(Boolean).filter(row => { const ref = rowRef(row as PanelRowElement); const item = ref && meta.get(panelKey(ref)); return !item?.dismissed_at && (!!item?.pinned === pinned); });
  return <ul className="ws-rows">{visible}</ul>;
}
