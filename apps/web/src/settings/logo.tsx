// 一家服务的图标：矢量的是标，垫白底留边；位图是应用图标，自己带底色，铺满整格。没有图就写名字头一个字，底色按名字固定取一种。
import type { CSSProperties } from 'react';

export type LogoSize = 'xs' | 's' | 'm' | 'l';
const TONES = 5;
// 小的 svg 打包时会变成 data: 地址。
const isVector = (src: string) => src.endsWith('.svg') || src.startsWith('data:image/svg');
const toneOf = (name: string) => Array.from(name).reduce((sum, c) => sum + (c.codePointAt(0) ?? 0), 0) % TONES + 1;

export function Logo({ src, name, size = 'm' }: { src?: string; name: string; size?: LogoSize }) {
  if (!src) return <span className="logo logo-word" data-size={size} aria-hidden="true" style={{ '--logo-bg': `var(--av-${toneOf(name)})` } as CSSProperties}>{Array.from(name)[0]?.toUpperCase()}</span>;
  return <span className="logo" data-size={size} data-fill={isVector(src) ? undefined : ''} aria-hidden="true"><img src={src} alt="" loading="lazy" draggable={false} /></span>;
}
