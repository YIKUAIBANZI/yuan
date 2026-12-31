// 用量的日历：一格一天，越深用得越多；点一天看那天，再点放开。选了时间段又没点哪天时，那段以外的淡一点。
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent, PointerEvent } from 'react';
import type { UsageCalendar, UsageFamily, UsageRangeId } from '@yuan/shared';
import { amountOf, amountText, dayText, heatLevel, RANGE_DAYS, WEEKDAYS, type Unit } from './usage-format.ts';

const KEYS: Record<string, number> = { ArrowLeft: -7, ArrowRight: 7, ArrowUp: -1, ArrowDown: 1 };
const monthOf = (day: string) => Number(day.slice(5, 7));

export function Heat({ data, range, unit, only, day, onDay }: { data: UsageCalendar; range: UsageRangeId; unit: Unit; only?: string | undefined; day: string | null; onDay: (day: string | null) => void }) {
  const { days, since } = data;
  const [tip, setTip] = useState<{ at: number; x: number; y: number } | null>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const points = useMemo(() => {
    const families = only ? data.families.filter(f => f.id === only) : data.families;
    return days.map((_, i) => families.reduce((s, f) => ({ tokens: s.tokens + (f.points[i]?.tokens ?? 0), usd: s.usd + (f.points[i]?.usd ?? 0) }), { tokens: 0, usd: 0 }));
  }, [data, days, only]);
  const most = Math.max(0, ...points.map(p => amountOf(p, unit)));
  const weeks = Math.ceil(days.length / 7), last = days.length - 1, first = days.length - RANGE_DAYS[range];
  const used = (i: number) => since !== null && (days[i] ?? '') >= since;
  const text = (i: number) => amountText(points[i] ?? { tokens: 0, usd: 0 }, unit);

  // 窄的时候一年放不下，横着滑，先停在今天。
  useLayoutEffect(() => { const el = scroll.current; if (el) el.scrollLeft = el.scrollWidth; }, [weeks]);

  const hover = (event: PointerEvent) => {
    const cell = (event.target as HTMLElement).closest<HTMLElement>('button[data-day]');
    if (!cell || !wrap.current) return setTip(null);
    const c = cell.getBoundingClientRect(), w = wrap.current.getBoundingClientRect();
    setTip({ at: Number(cell.dataset.at), x: c.left - w.left + c.width / 2, y: c.top - w.top });
  };
  const picked = day === null ? last : days.indexOf(day);
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const step = KEYS[event.key];
    if (step === undefined) return;
    event.preventDefault();
    const at = picked + step, next = days[at];
    if (next === undefined || !used(at)) return;
    onDay(next);
    event.currentTarget.querySelector<HTMLElement>(`[data-day="${next}"]`)?.focus();
  };

  return <div className="heat-wrap" ref={wrap} onPointerOver={hover} onPointerLeave={() => setTip(null)}>
    <div className="heat-scroll" ref={scroll} onScroll={() => setTip(null)}>
      <div key={weeks} className="heat" role="group" aria-label="日历" onKeyDown={onKeyDown}>
        {WEEKDAYS.map((name, k) => k % 2 === 0 && <span key={name} className="heat-lab" style={{ gridArea: `${k + 2} / 1` }} aria-hidden="true">{name}</span>)}
        {Array.from({ length: weeks }, (_, w) => {
          const month = monthOf(days[w * 7] ?? '');
          // 头一个月只露一列时不写，免得和下个月的字挤在一起。
          const named = w === 0 ? monthOf(days[14] ?? '') === month : monthOf(days[(w - 1) * 7] ?? '') !== month;
          return named && <span key={w} className="heat-lab" style={{ gridArea: `1 / ${w + 2}` }} aria-hidden="true">{month}月</span>;
        })}
        {days.map((d, i) => {
          const w = Math.floor(i / 7), k = i % 7;
          const place = { gridArea: `${k + 2} / ${w + 2}`, '--d': (w * 2 + k) / (weeks * 2) } as CSSProperties;
          if (!used(i)) return <i key={d} className="heat-cell" data-none="" style={place} />;
          return <button key={d} type="button" className="heat-cell" data-day={d} data-at={i} data-l={heatLevel(amountOf(points[i] ?? { tokens: 0, usd: 0 }, unit), most)} data-off={day === null && i < first ? '' : undefined} style={place}
            aria-label={`${dayText(d)} ${text(i)}`} aria-pressed={d === day} tabIndex={i === picked ? 0 : -1} onClick={() => onDay(d === day ? null : d)} />;
        })}
      </div>
    </div>
    <div className="heat-tip" data-on={tip ? '' : undefined} style={{ '--x': `${tip?.x ?? 0}px`, '--y': `${tip?.y ?? 0}px` } as CSSProperties} aria-hidden="true">
      {tip && <><span>{dayText(days[tip.at] ?? '')}</span><b>{text(tip.at)}</b></>}
    </div>
  </div>;
}

/** 选中的那天：0 点到 24 点，一格一小时。 */
export function Hours({ families, unit }: { families: UsageFamily[]; unit: Unit }) {
  const hours = Array.from({ length: 24 }, (_, h) => families.reduce((s, f) => ({ tokens: s.tokens + (f.hours?.[h]?.tokens ?? 0), usd: s.usd + (f.hours?.[h]?.usd ?? 0) }), { tokens: 0, usd: 0 }));
  const most = Math.max(...hours.map(p => amountOf(p, unit)));
  return <div className="usage-hours">
    <div className="heat-hours" role="img" aria-label="这天每小时的用量">
      {hours.map((p, h) => <i key={h} data-l={heatLevel(amountOf(p, unit), most)} title={`${h} 时 · ${amountText(p, unit)}`} />)}
    </div>
    <div className="heat-hours-x" aria-hidden="true"><span>0 时</span><span>12</span><span>24</span></div>
  </div>;
}
