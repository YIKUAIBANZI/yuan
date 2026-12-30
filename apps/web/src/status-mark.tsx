import type { Mark } from './ui-state.ts';

// 外形是元那块屏幕的方圆，从顶上正中起笔，进度沿着边走。--mark-edge（tokens.css）是同一条线，要一起改。
const EDGE = 'M10 1.6C16.1 1.6 18.4 3.9 18.4 10S16.1 18.4 10 18.4 1.6 16.1 1.6 10 3.9 1.6 10 1.6Z';
const TICK = 'M6.3 10.4 8.9 13 13.9 7.4';
const CROSS = 'M7.2 7.2l5.6 5.6M12.8 7.2l-5.6 5.6';
// 停着的两道杠就是元的两只眼睛。
const EYES = 'M7.6 7.1v5.8M12.4 7.1v5.8';
const GLYPH: Record<Exclude<Mark, 'run' | 'stuck'>, string> = { wait: 'M10 5.8v5M10 14.1v.01', review: TICK, ok: TICK, seen: TICK, todo: TICK, bad: CROSS, drop: CROSS, paused: EYES };
// 指上去换成的：接着做，重新执行。
const NEXT = { resume: 'M8.2 6.9v6.2l5-3.1z', redo: 'M14.2 10.2a4.2 4.2 0 1 1-1.25-3M13.9 5v2.7h-2.7' };
// 刚开工也露一截，不像空框。
const LEAST = 0.12;

/** 一件事走到哪的图标，整个看板用同一组。大小跟 --mark 走，颜色在 .mark-* 里。
 *  ratio 只给在办的：做到几成，沿边画多长；不知道是 null，一截光绕着边走。
 *  next 给停着、没做成又能点的：平时藏着，指上去换出来。 */
export function StatusMark({ mark, ratio = null, next }: { mark: Mark; ratio?: number | null; next?: keyof typeof NEXT }) {
  if (mark === 'run' && ratio === null) return <span className="mark mark-run mark-spin" aria-hidden="true" />;
  if (mark === 'run' || mark === 'stuck') {
    const shown = Math.min(Math.max(ratio ?? 0.3, LEAST), 1);
    return <svg className={`mark mark-${mark}`} viewBox="0 0 20 20" aria-hidden="true">
      <path className="mark-track" d={EDGE} />
      <path className="mark-arc" d={EDGE} pathLength="100" strokeDasharray="100" strokeDashoffset={100 * (1 - shown)} />
    </svg>;
  }
  return <svg className={`mark mark-${mark}`} viewBox="0 0 20 20" aria-hidden="true">
    <path className="mark-box" d={EDGE} />
    <path className="mark-glyph" d={GLYPH[mark]} pathLength="1" />
    {next && <path className="mark-next" data-next={next} d={NEXT[next]} />}
  </svg>;
}
