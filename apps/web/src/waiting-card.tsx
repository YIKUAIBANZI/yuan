import { useState } from 'react';
import { useTaskPanel } from './task-panel.tsx';
import { readLocal, writeLocal } from './ui-state.ts';
import type { InboxItem } from '@yuan/shared';
import { Icon } from './icon.tsx';
import { InboxCard, type BoardRead } from './task-thread.tsx';
import type { WorkerLabel } from './workers.ts';

const KINDS: Record<InboxItem['kind'], string> = { approval: '待批准', question: '待回答', alert: '提醒', wait: '' };

/** 等你卡开着哪一张、收起了哪几张。对话里说的是同一问时要跟着它变，所以由对话栏拿着。
 * items 按急的在前。listed：右栏正列着这些事，这里只留最急的一件。 */
export function useWaitingCards(items: InboxItem[], listed = false) {
  const panel = useTaskPanel();
  const storageKey = `yuan.waiting-dismissed.v1:${panel?.snapshot?.namespace ?? 'unpaired'}`;
  const load = () => readLocal<Record<string,string>>(storageKey,{},(v): v is Record<string,string> => !!v && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every(s => typeof s === 'string'));
  const [state,setState] = useState(() => ({ key: storageKey,dismissed: load() }));
  const dismissed = state.key === storageKey ? state.dismissed : load();
  const setDismissed = (value: Record<string,string>) => { writeLocal(storageKey,value);setState({ key: storageKey,dismissed: value }); };
  const [cursor, setCursor] = useState(0);
  const visible = (listed ? items.slice(0, 1) : items).filter(i => dismissed[i.id] !== JSON.stringify(i));
  const item = visible[cursor % visible.length];
  const dismiss = (item: InboxItem) => {
    const alive = new Set(items.map(i => i.id));
    setDismissed({ ...Object.fromEntries(Object.entries(dismissed).filter(([id]) => alive.has(id))),[item.id]: JSON.stringify(item) });
    setCursor(0);
  };
  return { items, listed, item, more: visible.length > 1, next: () => setCursor(c => (c + 1) % visible.length), dismiss, expand: () => setDismissed({}) };
}

/** 贴在输入框上方的等你卡：支持切下一件与暂时收起（不放弃任务），避免队头阻塞；全部收起后退成一行轻条。
 * total 是右栏「等你」那个数，右栏正列着时不再数一遍。 */
export function WaitingCard({ cards, total = cards.items.length, read, changed, onMore, workerLabel }: { cards: ReturnType<typeof useWaitingCards>; total?: number; read: BoardRead; changed: () => void; onMore: () => void; workerLabel?: WorkerLabel }) {
  const { items, listed, item } = cards;
  if (items.length === 0 || (!item && listed)) return null;
  if (!item) {
    return <div className="waiting-collapsed" role="status">
      <span className="waiting-kind">还有 {total || items.length} 件待处理</span>
      <div className="waiting-head-acts">
        <button type="button" className="link-btn" onClick={cards.expand}>展开</button>
        <button type="button" className="link-btn" onClick={onMore}>在任务中查看</button>
      </div>
    </div>;
  }
  return <section className="waiting-card" aria-label="待处理">
    <header className="waiting-head">
      <span className="waiting-kind">{KINDS[item.kind]}</span>
      {item.context?.task_title && <span className="waiting-task">{item.context.task_title}</span>}
      <div className="waiting-head-acts">
        {cards.more && <button type="button" className="link-btn waiting-next" onClick={cards.next}>下一件</button>}
        {!listed && total > 1 && <button type="button" className="link-btn waiting-more" onClick={onMore}>还有 {total - 1} 件</button>}
        <button type="button" className="icon-btn waiting-dismiss" aria-label="暂时收起" title="暂时收起（可在任务面板查看）" onClick={() => cards.dismiss(item)}><Icon name="close" /></button>
      </div>
    </header>
    <InboxCard key={item.id} item={item} read={read} changed={changed} workerLabel={workerLabel} />
  </section>;
}
