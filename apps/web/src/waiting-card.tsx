import { useState } from 'react';
import { useTaskPanel } from './task-panel.tsx';
import { readLocal, writeLocal } from './ui-state.ts';
import type { InboxItem } from '@yuan/shared';
import { Icon } from './icon.tsx';
import { InboxCard, type BoardRead } from './task-thread.tsx';
import type { WorkerLabel } from './workers.ts';

const KINDS: Record<InboxItem['kind'], string> = { approval: '待批准', question: '待回答', alert: '提醒', wait: '' };

// 不点就走不下去的在前：要批的、在问的、提醒；同样急的先来的在前。
const URGENCY: InboxItem['kind'][] = ['approval', 'question', 'alert', 'wait'];
export const byUrgency = (items: readonly InboxItem[]): InboxItem[] =>
  [...items].sort((a, b) => URGENCY.indexOf(a.kind) - URGENCY.indexOf(b.kind) || a.created_at.localeCompare(b.created_at));

/** 贴在输入框上方的等你卡：支持切下一件与暂时收起（不放弃任务），避免队头阻塞；全部收起后退成一行轻条。
 * items 按急的在前；total 是右栏「等你」那个数。listed：右栏正列着这些事，这里只留最急的一件，不再数一遍。 */
export function WaitingCard({ items, total = items.length, listed = false, read, changed, debug, onMore, workerLabel }: { items: InboxItem[]; total?: number; listed?: boolean; read: BoardRead; changed: () => void; debug: boolean; onMore: () => void; workerLabel?: WorkerLabel }) {
  const panel = useTaskPanel();
  const storageKey = `yuan.waiting-dismissed.v1:${panel?.snapshot?.namespace ?? 'unpaired'}`;
  const load = () => readLocal<Record<string,string>>(storageKey,{},(v): v is Record<string,string> => !!v && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every(s => typeof s === 'string'));
  const [state,setState] = useState(() => ({ key: storageKey,dismissed: load() }));
  const dismissed = state.key === storageKey ? state.dismissed : load();
  const setDismissed = (value: Record<string,string>) => { writeLocal(storageKey,value);setState({ key: storageKey,dismissed: value }); };
  const [cursor, setCursor] = useState(0);
  if (items.length === 0) return null;
  const visible = (listed ? items.slice(0, 1) : items).filter(i => dismissed[i.id] !== JSON.stringify(i));
  if (visible.length === 0 && listed) return null;
  if (visible.length === 0) {
    return <div className="waiting-collapsed" role="status">
      <span className="waiting-kind">还有 {total || items.length} 件待处理</span>
      <div className="waiting-head-acts">
        <button type="button" className="link-btn" onClick={() => setDismissed({})}>展开</button>
        <button type="button" className="link-btn" onClick={onMore}>在任务中查看</button>
      </div>
    </div>;
  }
  const index = cursor % visible.length;
  const item = visible[index] as (typeof visible)[number];
  const dismiss = () => {
    const alive = new Set(items.map(i => i.id));
    setDismissed({ ...Object.fromEntries(Object.entries(dismissed).filter(([id]) => alive.has(id))),[item.id]: JSON.stringify(item) });
    setCursor(0);
  };
  const next = () => setCursor(c => (c + 1) % visible.length);
  return <section className="waiting-card" aria-label="待处理">
    <header className="waiting-head">
      <span className="waiting-kind">{KINDS[item.kind]}</span>
      {item.context?.task_title && <span className="waiting-task">{item.context.task_title}</span>}
      <div className="waiting-head-acts">
        {visible.length > 1 && <button type="button" className="link-btn waiting-next" onClick={next}>下一件</button>}
        {!listed && total > 1 && <button type="button" className="link-btn waiting-more" onClick={onMore}>还有 {total - 1} 件</button>}
        <button type="button" className="icon-btn waiting-dismiss" aria-label="暂时收起" title="暂时收起（可在任务面板查看）" onClick={dismiss}><Icon name="close" /></button>
      </div>
    </header>
    <InboxCard key={item.id} item={item} read={read} changed={changed} debug={debug} workerLabel={workerLabel} />
  </section>;
}
