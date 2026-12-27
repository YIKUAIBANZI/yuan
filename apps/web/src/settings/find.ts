// 左栏搜索里的「设置」：分区和里面的每一条，名字都从设置页自己的定义来。
import { useState } from 'react';
import type { ChannelView } from '@yuan/shared';
import { part } from '../later.tsx';
import type { SettingsAt, SettingsContext } from './sheet.tsx';

// 设置卡单独成包：左栏在首屏，不能把它静态带进来。空闲时已经取好，搜的那一下多半现成。
const sheet = part(() => import('./sheet.tsx'));

/** note：这一条在哪个分区，分区自己那条没有。 */
export type SettingHit = { key: string; text: string; note?: string; at: NonNullable<SettingsAt> };

/** core 不一定有的分区，开始搜的那一下问一次；问到之前不列。 */
export function useSettingsFind(read: SettingsContext['read'], channels: ChannelView[]) {
  const [found, setFound] = useState<string[]>([]);
  const find = (hit: (text: string) => boolean): SettingHit[] => (sheet.loaded()?.SECTIONS ?? []).filter(s => !s.probe || found.includes(s.id)).flatMap(s => [
    ...hit(s.label) ? [{ key: s.id, text: s.label, at: { section: s.id } }] : [],
    ...(s.items?.({ channels }) ?? []).filter(i => hit(i.label)).map(({ id, label, page }) => ({
      key: `${s.id}:${id}`, text: label, note: s.label, at: page === undefined ? { section: s.id, item: id } : { section: s.id, page },
    })),
  ]);
  const ask = async () => {
    const { probeSections } = await sheet.get();
    // 包刚到，先把一定有的分区列出来。
    setFound(ids => [...ids]);
    setFound(await probeSections(read));
  };
  // 取不到（断网、旧包没了）就不列设置；点开设置那一下会换成新版。
  return { ask: () => void ask().catch(() => undefined), find };
}
