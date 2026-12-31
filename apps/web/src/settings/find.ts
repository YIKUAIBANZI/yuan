// 左栏搜索里的「设置」：分区和里面的每一条，名字都从设置页自己的定义来。
import { useState } from 'react';
import type { ChannelView } from '@yuan/shared';
import { part } from '../later.tsx';
import { useMachine } from '../machine.ts';
import type { SettingHit, SettingsContext } from './sheet.tsx';

// 设置卡单独成包：左栏在首屏，不能把它静态带进来。空闲时已经取好，搜的那一下多半现成。
const sheet = part(() => import('./sheet.tsx'));

/** 不一定有的分区，开始搜的那一下问一次；问到之前不列。 */
export function useSettingsFind(read: SettingsContext['read'], channels: ChannelView[]) {
  const machine = useMachine();
  const [found, setFound] = useState<string[]>([]);
  const find = (hit: (text: string) => boolean): SettingHit[] => sheet.loaded()?.findSettings(found, { channels, machine }, hit) ?? [];
  const ask = async () => {
    const { probeSections } = await sheet.get();
    // 包刚到，先把一定有的分区列出来。
    setFound(ids => [...ids]);
    setFound(await probeSections(read));
  };
  // 取不到（断网、旧包没了）就不列设置；点开设置那一下会换成新版。
  return { ask: () => void ask().catch(() => undefined), find };
}
