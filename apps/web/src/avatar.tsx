import { LookView, useLook, type LookSize, type Mood } from './look.tsx';

/** 头像身上的状态点：在跑、派不了、等你。没有就不画。 */
export type AvatarDot = 'run' | 'off' | 'wait' | null;

/** bot 和直连那几家的头像：bot 用主人挑的，没挑过的和别家按名字给一个默认的。 */
export function Avatar({ name, size, dot = null, mood = 'idle', live = false }: { name: string; size: LookSize; dot?: AvatarDot; mood?: Mood; live?: boolean }) {
  return <span className={`avatar avatar-${size}`} aria-hidden="true">
    <LookView look={useLook(name)} mood={mood} size={size} live={live} />
    {dot && <span className="avatar-dot" data-dot={dot} />}
  </span>;
}
