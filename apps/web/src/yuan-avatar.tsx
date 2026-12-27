import { LookView, useYuanLook, type LookSize, type Mood } from './look.tsx';
import type { AvatarState } from './ui-state.ts';

export const YUAN_MOOD: Record<AvatarState, Mood> = {
  connecting: 'idle', idle: 'idle', working: 'working', making_something: 'working', waiting_for_subagents: 'waiting', milestone_level_up: 'done', stuck: 'stuck',
};

/** 元的头像。连接中整个褪色（chat.css）。 */
export function YuanAvatar({ state, size, animated }: { state: AvatarState; size: LookSize; animated: boolean }) {
  return <span className={`yuan-av yuan-av-${size}`} data-avatar-state={state} aria-hidden="true">
    <LookView look={useYuanLook()} mood={YUAN_MOOD[state]} size={size} live={animated} />
  </span>;
}
