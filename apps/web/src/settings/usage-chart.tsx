// 用量的折线图：一家一条线，底下一层淡淡的填色；指针或左右键吸到某一格，提示里列这一格每家多少。
import { useId, useState } from 'react';
import type { CSSProperties, KeyboardEvent, PointerEvent } from 'react';
import type { UsageFamily } from '@yuan/shared';
import { bucketText, bucketTick, toneColor } from './usage-format.ts';

type Point = UsageFamily['points'][number];
type Props = {
  buckets: string[];
  families: UsageFamily[];
  pick: (point: Point) => number;
  /** 提示里的数，和纵轴上的数。 */
  text: (n: number) => string;
  tick: (n: number) => string;
  label: string;
};

/** 纵轴的步长取 1、2、2.5、5 乘 10 的幂，三格上下，刻度好念。 */
function niceStep(max: number) {
  const raw = max / 3;
  const p = 10 ** Math.floor(Math.log10(raw));
  return ([1, 2, 2.5, 5].find(m => m * p >= raw) ?? 10) * p;
}

/** 单调三次曲线（d3 monotoneX 的做法）：顺滑，但不会冲过相邻两点，零不会画成负的。 */
function monotone(pts: [number, number][]) {
  if (pts.length < 3) return `M${pts.map(p => p.join(',')).join('L')}`;
  // 下标都在界内（i 来自同一个数组），取出来当有值。
  const at = <T,>(list: T[], i: number) => list.at(i) as T;
  const h = at(pts, 1)[0] - at(pts, 0)[0];
  const s = pts.slice(1).map((p, i) => (p[1] - at(pts, i)[1]) / h);
  const sign = (n: number) => n < 0 ? -1 : 1;
  const t = pts.map((_, i) => {
    const a = s[i - 1], b = s[i];
    return a === undefined || b === undefined ? 0 : (sign(a) + sign(b)) * Math.min(Math.abs(a), Math.abs(b), Math.abs(a + b) / 4) || 0;
  });
  t[0] = (3 * at(s, 0) - at(t, 1)) / 2;
  t[pts.length - 1] = (3 * at(s, -1) - at(t, -2)) / 2;
  const d = h / 3;
  return pts.reduce((path, [x, y], i) => {
    if (i === 0) return `M${x},${y}`;
    const [x0, y0] = at(pts, i - 1);
    return `${path}C${x0 + d},${y0 + d * at(t, i - 1)},${x - d},${y - d * at(t, i)},${x},${y}`;
  }, '');
}

export function UsageChart({ buckets, families, pick, text, tick, label }: Props) {
  const gradient = useId().replace(/[^a-zA-Z0-9]/g, '');
  const [at, setAt] = useState<number | null>(null);
  const n = buckets.length;
  const max = Math.max(0, ...families.flatMap(f => f.points.map(pick)));
  const step = max > 0 ? niceStep(max) : 1;
  const top = max > 0 ? step * Math.ceil(max / step) : 1;
  const ticks = max > 0 ? Array.from({ length: Math.round(top / step) + 1 }, (_, i) => i * step) : [0];
  const xOf = (i: number) => n > 1 ? i / (n - 1) : 0.5;
  const yOf = (v: number) => 1 - v / top;
  const lines = max > 0 ? families.map(f => {
    const line = monotone(f.points.map((p, i) => [xOf(i) * 100, yOf(pick(p)) * 100]));
    return { f, line, area: `${line}L100,100L0,100Z` };
  }) : [];
  const mid = Math.floor((n - 1) / 2);

  const move = (event: PointerEvent<HTMLDivElement>) => {
    const r = event.currentTarget.getBoundingClientRect();
    setAt(Math.round(Math.min(Math.max((event.clientX - r.left) / r.width, 0), 1) * (n - 1)));
  };
  const onKeyDown = (event: KeyboardEvent) => {
    const go = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
    if (go === undefined) return;
    event.preventDefault();
    setAt(i => i === null ? n - 1 : Math.min(Math.max(i + go, 0), n - 1));
  };
  const bucket = at === null ? undefined : buckets[at];

  return <div className="usage-chart">
    <div className="usage-plot" tabIndex={0} role="img" aria-label={`${label}，${bucketText(buckets[0] ?? '')}到${bucketText(buckets.at(-1) ?? '')}`}
      onPointerMove={move} onPointerLeave={() => setAt(null)} onKeyDown={onKeyDown} onBlur={() => setAt(null)}>
      {ticks.map(v => <span key={v} className="usage-grid" style={{ '--y': yOf(v) } as CSSProperties}><span className="usage-y">{tick(v)}</span></span>)}
      <svg className="usage-lines" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
        {lines.map(({ f, line, area }, i) => <g key={f.id} style={{ '--c': toneColor(f.tone) } as CSSProperties}>
          {/* 渐变放在这一组里面，色标才能继承这家的 --c。 */}
          <linearGradient id={`${gradient}g${i}`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" className="usage-fill-top" />
            <stop offset="1" className="usage-fill-end" />
          </linearGradient>
          <path className="usage-area" d={area} fill={`url(#${gradient}g${i})`} />
          <path className="usage-line" d={line} vectorEffect="non-scaling-stroke" />
        </g>)}
      </svg>
      {at !== null && <>
        <i className="usage-cursor" style={{ '--x': xOf(at) } as CSSProperties} aria-hidden="true" />
        {lines.map(({ f }) => <i key={f.id} className="usage-dot" aria-hidden="true"
          style={{ '--x': xOf(at), '--y': yOf(pick(f.points[at] as Point)), '--c': toneColor(f.tone) } as CSSProperties} />)}
      </>}
    </div>
    <div className="usage-x" aria-hidden="true">
      {[0, mid, n - 1].filter((i, k, all) => i >= 0 && all.indexOf(i) === k).map(i =>
        <span key={i} style={{ '--x': xOf(i) } as CSSProperties}>{bucketTick(buckets[i] ?? '')}</span>)}
    </div>
    <div className="usage-tip" role="status" data-on={bucket ? '' : undefined} data-flip={at !== null && xOf(at) > 0.5 ? '' : undefined}
      style={{ '--x': at === null ? 0 : xOf(at) } as CSSProperties}>
      {bucket && <>
        <span className="usage-tip-when">{bucketText(bucket)}</span>
        {families.map(f => <span key={f.id} className="usage-tip-row" style={{ '--c': toneColor(f.tone) } as CSSProperties}>
          <i className="usage-swatch" /><span>{f.label}</span><b>{text(pick(f.points[at ?? 0] as Point))}</b>
        </span>)}
      </>}
    </div>
  </div>;
}
