// Profile 那一行和选择面板共用的几样：头像、浏览器的图标、邮箱、一颗点加一个词的状态、装扩展的小动画、会收起的一块。
import { Fragment } from 'react';
import type { ReactNode } from 'react';
import type { BrowserResponse, ComputerApp } from '@yuan/shared';
import { LookView, useYuanLook } from '../look.tsx';
import { AppIcon } from './app-picker.tsx';

export type Profile = NonNullable<BrowserResponse['profile']>;
export type Option = Profile['options'][number];
export type Status = NonNullable<Profile['status']>;

/** 状态分成几种样子。quiet：刚点了连接、core 还没开始认，先转着，不写「未连接」。 */
export type Tone = 'busy' | 'ok' | 'run' | 'off' | 'warn';
export const toneOf = (s: Status, quiet: boolean): Tone => quiet || s.busy ? 'busy'
  : s.ok ? (s.using ? 'run' : 'ok') : s.action?.id === 'connect' ? 'off' : 'warn';

export const isCalm = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/** 首字加颜色，颜色按它排第几个定（独立环境占着第 0 个）；独立环境是元自己的头像。children 挂在右下角。 */
export function Face({ option, options, size, live = false, children }: { option: Option; options: Option[]; size: 'rail' | 'now' | 'cell' | 'big'; live?: boolean; children?: ReactNode }) {
  const look = useYuanLook();
  if (option.id === null) return <span className="pf-face" data-size={size} aria-hidden="true"><LookView look={look} mood="idle" size={size === 'big' ? 'l' : 'row'} live={live} /></span>;
  return <span className="pf-face" data-size={size} data-tint={(options.indexOf(option) - 1) % 5} aria-hidden="true">{Array.from(option.label)[0]?.toUpperCase()}{children}</span>;
}

/** 应用图标是一块圆角白底，这里只留中间那个标。没到之前是一个浅色的圆。 */
export function BrowserIcon({ app }: { app: ComputerApp | undefined }) {
  return app ? <span className="pf-browser"><AppIcon key={app.bundle} app={app} /></span> : null;
}

/** 长邮箱只在 @ 前和域名的点前折。 */
export function Mail({ text }: { text: string }) {
  const cut = text.lastIndexOf('@');
  if (cut < 0) return text;
  return <>{text.slice(0, cut)}<span className="pf-unit">{text.slice(cut).split('.').map((part, i) => <Fragment key={i}>{i > 0 && <><wbr />.</>}{part}</Fragment>)}</span></>;
}

export function StatusWord({ status, quiet }: { status: Status; quiet: boolean }) {
  const tone = toneOf(status, quiet);
  // 折行时「正在使用：」和任务名各自成一块。
  const cut = status.text.indexOf('：') + 1;
  return <span className="pf-status" data-tone={tone} data-quiet={quiet ? '' : undefined} role="status">
    <i className={tone === 'busy' ? 'spin-ring' : undefined} aria-hidden="true" /><span>{status.text.slice(0, cut)}<span className="pf-unit">{status.text.slice(cut)}</span></span>
  </span>;
}

/** 高度从 0 长出来；收着时里面点不到。 */
export function Unfold({ open, children }: { open: boolean; children: ReactNode }) {
  return <div className="fold pf-fold" data-open={open ? '' : undefined} inert={!open}><div>{children}</div></div>;
}

/** 装扩展的两步画成一小段：拨开开发者模式，把文件夹拖进来。 */
export function InstallClip() {
  return <svg className="pf-clip" viewBox="0 0 248 124" aria-hidden="true">
    <rect className="clip-win" width="248" height="124" rx="12" /><rect className="clip-ghost" x="14" y="13" width="44" height="7" rx="3.5" />
    <rect className="clip-dev" x="210" y="10" width="24" height="14" rx="7" /><circle className="clip-knob" cx="217" cy="17" r="5" /><circle className="clip-ring" cx="222" cy="17" r="13" />
    {[36, 80].flatMap(y => [14, 91, 168].map(x => <rect key={`${x} ${y}`} className="clip-tile" x={x} y={y} width="66" height="36" rx="7" />))}
    <rect className="clip-zone" x="86" y="31" width="76" height="46" rx="10" />
    <g className="clip-drag">
      <path className="clip-folder" d="M108 47a3 3 0 0 1 3-3h8l3 4h15a3 3 0 0 1 3 3v13a3 3 0 0 1-3 3h-26a3 3 0 0 1-3-3z" /><path className="clip-folder-top" d="M108 53h32v11a3 3 0 0 1-3 3h-26a3 3 0 0 1-3-3z" />
      <path className="clip-hand" d="M131 58v15l3.6-3.4 2.5 5.6 3-1.3-2.5-5.5h5z" />
    </g>
  </svg>;
}
