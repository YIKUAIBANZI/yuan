// 「等你」有几件：右栏那一组和程序坞角标用同一个数。
import { panelKey } from '@yuan/shared';
import type { ChannelView, ConversationView, PanelItem, PanelRef } from '@yuan/shared';
import type { Grouped } from './ui-state.ts';

export type Waiting = { grouped: Pick<Grouped, 'loose' | 'pending'>; taskConvs: ConversationView[]; down: ChannelView[]; skills: number };

/** 置顶的、收起的在别的组里，不在这儿重复数。 */
export function countWaiting({ grouped, taskConvs, down, skills }: Waiting, items: readonly PanelItem[]): number {
  const elsewhere = new Set(items.filter(i => i.pinned || i.dismissed_at).map(panelKey));
  const here = (kind: PanelRef['kind'], id: string) => !elsewhere.has(panelKey({ kind, id }));
  return taskConvs.filter(c => c.status !== 'running' && here('conversation', c.id)).length
    + down.length + (skills > 0 ? 1 : 0) + grouped.loose.length
    + grouped.pending.filter(t => here('task', t.id)).length;
}
