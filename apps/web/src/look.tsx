import { createContext, useContext, useEffect, useId, useRef } from 'react';
import type { ReactElement } from 'react';
import { YUAN_LOOK, defaultLook } from '@yuan/shared';
import type { BotView, Look, LookShape } from '@yuan/shared';
import { POSE, SHADE, moveLook, type LookMotion } from './look-motion.ts';

/** 五种状态各一张脸。 */
export const MOODS = ['idle', 'working', 'waiting', 'done', 'stuck'] as const;
export type Mood = (typeof MOODS)[number];
export type LookSize = 'm' | 'row' | 'id' | 'l' | 'xl';

/** 主人挑过的头像：元的，和各个 bot 的（按名字查，在岗的不重名）。 */
export type Looks = { yuan: Look | undefined; bots: readonly Pick<BotView, 'name' | 'look'>[] };
export const LooksContext = createContext<Looks>({ yuan: undefined, bots: [] });
export const useYuanLook = (): Look => useContext(LooksContext).yuan ?? YUAN_LOOK;
export const useLook = (name: string): Look => useContext(LooksContext).bots.find(b => b.name === name)?.look ?? defaultLook(name);

export const lookKey = (look: Look) => 'image' in look ? look.image : `${look.shape}-${look.tint}`;

/** 一个头像。live 的会动（look-motion.ts），不 live 的是同一张脸的定格。 */
export function LookView({ look, mood, size, live }: { look: Look; mood: Mood; size: LookSize; live: boolean }) {
  const svg = useRef<SVGSVGElement>(null);
  const motion = useRef<LookMotion | null>(null);
  const clip = `look-${useId().replace(/[^a-zA-Z0-9]/g, '')}`;
  const key = lookKey(look);
  const shape = 'image' in look ? null : look.shape;
  const pose = shape && POSE[shape];
  const shade = pose?.shade;

  useEffect(() => {
    const el = svg.current;
    if (!live || !el) return;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)');
    const sync = () => {
      motion.current?.stop();
      motion.current = reduce.matches ? null : moveLook(el, shape);
    };
    sync();
    reduce.addEventListener('change', sync);
    return () => { reduce.removeEventListener('change', sync); motion.current?.stop(); motion.current = null; };
  }, [live, key, shape]);
  useEffect(() => { motion.current?.setMood(mood); }, [mood, live, key]);

  const body = <g data-p="body" transform={pose ? `rotate(${pose.tilt} 60 ${shade ? 66 : 96})` : undefined}>
    {'image' in look
      ? <image href={`/api/looks/${look.image}`} x="-6" y="-6" width="132" height="132" preserveAspectRatio="xMidYMid slice" />
      : <Body shape={look.shape} faces={live ? null : mood} />}
  </g>;
  const rays = <><path data-p="ray" d="M-6 1-10-8" /><path data-p="ray" d="M0 3 4-6" /><path data-p="ray" d="M4 8 12 4" /></>;

  return <svg ref={svg} key={key} className="look" viewBox="3 3 114 114" data-size={size} data-float={shade ? '' : undefined} data-tint={'image' in look ? undefined : look.tint} data-shape={shape ?? 'image'} data-mood={mood} data-face={mood} aria-hidden="true">
    <defs>{shade
      ? <radialGradient id={clip}><stop offset="0" stopOpacity=".24" /><stop offset=".54" stopOpacity=".11" /><stop offset="1" stopOpacity="0" /></radialGradient>
      : <clipPath id={clip}><circle cx="60" cy="60" r="53.2" /></clipPath>}</defs>
    <circle className="look-disc" cx="60" cy="60" r="54.5" />
    {shade ? <>
      <g data-p="shade" transform={`translate(60 ${SHADE.y})`} opacity={SHADE.deep} fill={`url(#${clip})`}><ellipse rx={shade * 1.18} ry="4.8" /><ellipse rx={shade * .72} ry="2.7" /></g>
      {body}
      <g className="look-line look-mark" data-f="working" transform="translate(98 16)">{rays}</g>
      <Marks />
    </> : <g clipPath={`url(#${clip})`}>
      {body}
      {shape && <g className="look-line" data-f="working" transform="translate(87 24)">{rays}</g>}
    </g>}
    <circle className="look-ring" cx="60" cy="60" r="54.5" />
    {!shape && <Badge />}
  </svg>;
}

// 八种壳：壳、屏和脸的位置各不同，会单独动的零件带 data-p。壳不是圆角方块的写成路径；at 是整个摆在哪。
type Box = [number, number, number, number, number];
const HOVER = 'translate(60 52.5) scale(.96) translate(-60 -58)';
const SHELLS: Record<LookShape, { back?: ReactElement; shell: Box | string; screen: Box; front?: ReactElement; face: [number, number]; at: string }> = {
  knobs: { shell: [21, 35, 78, 70, 17], screen: [29.5, 43.5, 61, 53, 11], face: [60, 69], at: 'translate(0 4)', back: <>
    <rect data-p="knob-l" className="look-shell" x="14" y="59" width="11" height="21" rx="5" />
    <rect data-p="knob-r" className="look-shell" x="95" y="59" width="11" height="21" rx="5" /></> },
  shutter: { shell: [19, 35, 82, 70, 16], screen: [28, 44, 64, 53, 10.5], face: [60, 69], at: 'translate(0 4)', back: <rect data-p="shutter" className="look-shell" x="68" y="26" width="18" height="12" rx="4.5" /> },
  antenna: { shell: [21, 41, 78, 68, 17], screen: [29.5, 50, 61, 52, 11], face: [60, 74], at: 'translate(0 8)', back: <g data-p="antenna">
    <path className="look-line" d="M60 42V26" /><circle className="look-shell" cx="60" cy="21" r="5.5" /><circle data-p="pulse" className="look-pulse" cx="60" cy="21" r="9" opacity="0" /></g> },
  flap: { shell: [21, 36, 78, 70, 15], screen: [29.5, 44, 61, 54, 10], face: [60, 78.5], at: 'translate(0 4)', front: <path data-p="flap" className="look-shell" d="M22 45C22 38 27 36 35 36H85C93 36 98 38 98 45L65 61.5Q60 64 55 61.5Z" /> },
  screen: { shell: [24, 26, 72, 62, 16], screen: [32, 34, 56, 46, 10], face: [60, 57], at: HOVER, front: <circle className="look-led" cx="87" cy="34.5" r="2.3" /> },
  finder: { shell: 'M20 46Q20 34 32 34L34 34Q36 27 44 27L53 27Q60 27 62 34L88 34Q100 34 100 46L100 74Q100 88 86 88L34 88Q20 88 20 74Z', screen: [29, 42, 62, 38, 10], face: [63, 61], at: HOVER,
    front: <circle data-p="rec" className="look-rec" cx="48" cy="33" r="2.4" /> },
  terminal: { shell: 'M25 46Q26 26 42 26L78 26Q94 26 95 46L95 72Q95 88 79 88L41 88Q25 88 25 72Z', screen: [34, 44, 52, 36, 10], face: [60, 62], at: HOVER, front: <>
    <path className="look-line look-fine" d="M42 28V34M48 28V34M54 28V34M60 28V34M66 28V34M72 28V34M78 28V34" /><path className="look-line" d="M27 40Q60 36 93 40" /></> },
  pager: { shell: [19, 40, 82, 48, 20], screen: [28, 48, 64, 32, 12], face: [60, 64], at: HOVER, back: <rect data-p="call" className="look-shell" x="33" y="33" width="14" height="9" rx="4" /> },
};
const box = ([x, y, width, height, rx]: Box) => ({ x, y, width, height, rx });

function Body({ shape, faces }: { shape: LookShape; faces: Mood | null }) {
  const s = SHELLS[shape];
  return <g transform={s.at}>
    {s.back}
    {typeof s.shell === 'string' ? <path className="look-shell" d={s.shell} /> : <rect className="look-shell" {...box(s.shell)} />}<rect className="look-screen" {...box(s.screen)} />
    {s.front}
    <g transform={`translate(${s.face.join(' ')})`}><g data-p="face">
      {Object.entries(FACES).filter(([on]) => faces === null || on.split(' ').includes(faces)).map(([on, face]) => <g key={on} data-f={on}>{face}</g>)}
    </g></g>
  </g>;
}

const eye = <rect className="look-ink" x="-3.2" y="-7.5" width="6.4" height="15" rx="3.2" />;
const blush = <><ellipse className="look-blush" cx="-18" cy="7.5" rx="4.5" ry="2.4" /><ellipse className="look-blush" cx="18" cy="7.5" rx="4.5" ry="2.4" /></>;
// 圈距要比线宽大得多，不然几圈糊成一坨；所以它用细线，不跟着尺寸变粗。
const swirl = <path data-p="swirl" className="look-line look-fine" d="M0 0C.4 0 .6 .7 0 1.1C-.6 1.4-1.8 1.1-2.1 0C-2.5-1.1-1.7-2.9 0-3.2C1.7-3.6 3.9-2.2 4.3 0C4.6 2.2 2.8 5 0 5.4C-2.8 5.7-6.1 3.4-6.4 0C-6.8-3.4-3.9-7.1 0-7.5" />;
/** 键是这张脸在哪几种样子里露面；后三种只在戳它、眨单眼时露一下。静的头像只画自己那张。 */
const FACES: Record<string, ReactElement> = {
  'idle working': <><g transform="translate(-10.5 0)"><g data-p="eye">{eye}</g></g><g transform="translate(10.5 0)"><g data-p="eye">{eye}</g></g></>,
  working: <path className="look-line" d="M-16-13-5.5-9M16-13 5.5-9" />,
  waiting: <><rect className="look-ink" x="-13.5" y="-8" width="4.8" height="16" rx="2.4" />
    <g transform="translate(9 0)"><g data-p="ask"><path className="look-line" d="M-4.2-5.5C-4.2-10 5-10 5-5C5-1.8.5-1 .5 2.5" /><circle className="look-ink" cx=".5" cy="7.5" r="2.1" /></g></g></>,
  done: <>{blush}<path className="look-line" d="M-16.5 1Q-10.5-8.5-4.5 1M4.5 1Q10.5-8.5 16.5 1M-5 7Q0 11.5 5 7" /></>,
  stuck: <path className="look-line" d="M-15-5-6 4M-6-5-15 4M6-5 15 4M15-5 6 4M-4.5 10H4.5" />,
  shy: <>{blush}<path className="look-line" d="M-15.5-5-7 0-15.5 5M15.5-5 7 0 15.5 5" /></>,
  wink: <><g transform="translate(-10.5 0)">{eye}</g><path className="look-line" d="M14.5-5.5 7 0 14.5 5.5" /></>,
  dizzy: <>{blush}<g transform="translate(-10.5 0)">{swirl}</g><g transform="translate(10.5 0) scale(-1 1)">{swirl}</g>
    <path className="look-line" d="M-4 10Q-2 8 0 10Q2 12 4 10" /></>,
};

/** 整机右上角、伸到圈外的那个符号；在干活的是三道短线，和探头的共用。 */
function Marks() {
  return <g className="look-mark">
    <g data-f="waiting" transform="translate(101 18)"><g data-p="mark-ask"><path className="look-line" d="M-3.5-5C-3.5-9.5 4.5-9.5 4.5-4.5C4.5-1.5.5-1 .5 2" /><circle className="look-ink" cx=".5" cy="6.8" r="1.9" /></g></g>
    <g data-f="done" transform="translate(98 17)"><g data-p="mark-done"><path className="look-line" d="M-6 1-1.5 5.5 7-4" /><path data-p="star" className="look-ink" transform="translate(10 9)" d="M0-5 1.4-1.4 5 0 1.4 1.4 0 5-1.4 1.4-5 0-1.4-1.4Z" /></g></g>
    <g data-f="stuck" transform="translate(101 18)"><g data-p="mark-stuck"><path className="look-line" d="M0-8V2" /><circle className="look-ink" cy="7.2" r="2" /></g></g>
  </g>;
}

/** 主人自己的图没有脸可变：右上角挂一枚小牌子说状态，待命时不挂。 */
function Badge() {
  return <g className="look-badge" transform="translate(97 23)"><g data-p="badge">
    <circle className="look-screen" r="14" />
    <path className="look-line" data-f="working" d="M-6 0H-5.9M0 0H.1M6 0H6.1" />
    <g data-f="waiting"><path className="look-line" d="M-4-3.5C-4-8 5-8 5-3C5 0 .5 .5 .5 3" /><circle className="look-ink" cx=".5" cy="7.5" r="2" /></g>
    <path className="look-line" data-f="done" d="M-6 .5-1.5 5 6.5-4.5" />
    <g data-f="stuck"><path className="look-line" d="M0-7V1.5" /><circle className="look-ink" cy="7" r="2" /></g>
  </g></g>;
}
