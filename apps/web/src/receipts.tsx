// 元替你办的小事（记下了、补充送到了、已请求停止）：那一轮回话下面一行小字。
import { useEffect, useState } from 'react';
import type { ActionReceiptView } from '@yuan/shared/receipts';
import { getJson } from './get-json.ts';
import { Icon, type IconName } from './icon.tsx';
import type { BoardRead } from './task-thread.tsx';
import { MAIN_THREAD } from './thread-state.ts';

export type Receipts = Record<string, ActionReceiptView[]>;

const ICONS: Record<ActionReceiptView['kind'], IconName> = { remember: 'check', steer: 'send', stop: 'stop' };

/** 看板的对话只有主线程；stamp（每轮结束加一）变了重取。 */
export function useReceipts(read: BoardRead, stamp: number): Receipts {
  const [receipts, setReceipts] = useState<Receipts>({});
  useEffect(() => {
    let live = true;
    void getJson<{ receipts: Receipts }>(read, `/api/receipts?thread_id=${MAIN_THREAD}`).then(got => { if (got.ok && live) setReceipts(got.value.receipts); });
    return () => { live = false; };
  }, [read, stamp]);
  return receipts;
}

export function ReceiptLines({ receipts }: { receipts: ActionReceiptView[] }) {
  return receipts.map((r, i) => <p key={i} className="msg-receipt" data-kind={r.kind}><Icon name={ICONS[r.kind]} />{r.text}</p>);
}
