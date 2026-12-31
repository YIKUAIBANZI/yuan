// 挑日子和时间：月历、时间格、点一下就定的几个快捷选项。系统自带的日期框要一段段改数字，这里点一下就行。
import { Fragment, useEffect, useId, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { Icon, type IconName } from './icon.tsx';
import { addDays, addMonths, dayText, monthGrid, shiftWall, WEEKDAYS, type Wall } from './when.ts';

const KEYS: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };
export function Calendar({ value, min, today, onPick }: { value: string; min?: string; today: string; onPick: (date: string) => void }) {
  const [month, setMonth] = useState((value || today).slice(0, 7));
  const [way, setWay] = useState<'next' | 'prev'>('next');
  const grid = useRef<HTMLDivElement>(null);
  const chase = useRef(false);
  const turn = (to: string) => { setWay(to > month ? 'next' : 'prev'); setMonth(to); };
  useEffect(() => { if (value) setMonth(value.slice(0, 7)); }, [value]);
  useEffect(() => {
    if (!chase.current) return;
    chase.current = false;
    grid.current?.querySelector<HTMLElement>(`[data-day="${value}"]`)?.focus();
  }, [value, month]);
  const onKeyDown = (event: KeyboardEvent) => {
    const step = KEYS[event.key];
    if (step === undefined) return;
    event.preventDefault();
    const from = (event.target as HTMLElement).dataset.day ?? (value || today);
    const to = addDays(from, step);
    if (min && to < min) return;
    chase.current = true;
    onPick(to);
  };
  const days = monthGrid(month);
  // 键盘从选中的那天进；没选就从今天或这个月第一天进。
  const entry = days.includes(value) ? value : days.includes(today) ? today : `${month}-01`;
  const [y, m] = month.split('-').map(Number) as [number, number];
  return <div className="cal">
    <div className="cal-head">
      <span className="cal-title" aria-live="polite">{y}年{m}月</span>
      <button type="button" className="icon-btn" aria-label="上个月" title="上个月" disabled={!!min && month <= min.slice(0, 7)} onClick={() => turn(addMonths(month, -1))}><Icon name="back" /></button>
      <button type="button" className="icon-btn" aria-label="下个月" title="下个月" onClick={() => turn(addMonths(month, 1))}><Icon name="chevron" /></button>
    </div>
    <div className="cal-week" aria-hidden="true">{[1, 2, 3, 4, 5, 6, 0].map(d => <span key={d}>{WEEKDAYS[d]}</span>)}</div>
    <div ref={grid} key={month} className="cal-days" data-way={way} role="group" aria-label={`${y}年${m}月`} onKeyDown={onKeyDown}>
      {days.map(d => <button key={d} type="button" className="cal-day" data-day={d} data-out={d.slice(0, 7) === month ? undefined : ''} data-today={d === today ? '' : undefined}
        aria-label={dayText(d, today)} aria-pressed={d === value} disabled={!!min && d < min} tabIndex={d === entry ? 0 : -1} onClick={() => onPick(d)}>{Number(d.slice(8))}</button>)}
    </div>
  </div>;
}

/** 时、分两格：直接打数字只改当天的时分；↑↓ 和两边的加减跨过午夜就换一天。分一次走 5。
 *  unset：还没设，格里的只是个起点。 */
export function TimeField({ value, onChange, label, unset = false }: { value: Wall; onChange: (at: Wall) => void; label: string; unset?: boolean }) {
  const [draft, setDraft] = useState<{ part: 0 | 1; text: string } | null>(null);
  const minute = useRef<HTMLInputElement>(null);
  const parts = value.slice(11).split(':') as [string, string];
  const set = (part: 0 | 1, text: string) => {
    const n = Math.min(Number(text), part === 0 ? 23 : 59);
    onChange(`${value.slice(0, 10)}T${(part === 0 ? [String(n).padStart(2, '0'), parts[1]] : [parts[0], String(n).padStart(2, '0')]).join(':')}`);
  };
  const cell = (part: 0 | 1) => <input ref={part === 1 ? minute : undefined} className="time-cell" inputMode="numeric" role="spinbutton" aria-label={`${label}，${part === 0 ? '时' : '分'}`}
    aria-valuenow={Number(parts[part])} aria-valuemin={0} aria-valuemax={part === 0 ? 23 : 59} value={draft?.part === part ? draft.text : parts[part]}
    onFocus={e => { e.currentTarget.select(); }} onBlur={() => setDraft(null)}
    onChange={e => {
      const text = e.target.value.replace(/\D/g, '').slice(-2);
      setDraft({ part, text });
      if (text) set(part, text);
      // 时打满两位，或第一位就大过 2，后面只能是分了。
      if (part === 0 && (text.length === 2 || Number(text) > 2)) minute.current?.focus();
    }}
    onKeyDown={e => {
      if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
      e.preventDefault(); setDraft(null);
      onChange(shiftWall(value, (e.key === 'ArrowUp' ? 1 : -1) * (part === 0 ? 60 : 5)));
    }} />;
  return <span className="time-field" role="group" aria-label={label} data-unset={unset || undefined}>
    <button type="button" className="time-step" aria-label="提前 30 分钟" title="提前 30 分钟" onClick={() => onChange(shiftWall(value, -30))}><Icon name="minus" /></button>
    <span className="time-cells">{cell(0)}<span aria-hidden="true">:</span>{cell(1)}</span>
    <button type="button" className="time-step" aria-label="推后 30 分钟" title="推后 30 分钟" onClick={() => onChange(shiftWall(value, 30))}><Icon name="plus" /></button>
  </span>;
}

/** 快捷选项一排：选中的那个亮着。 */
export function Presets({ label, options, value, onPick }: { label: string; options: { label: string; at: string }[]; value: string; onPick: (at: string) => void }) {
  return <div className="presets" role="group" aria-label={label}>
    {options.map(o => <button key={o.label} type="button" className="preset" aria-pressed={o.at === value} onClick={() => onPick(o.at)}>{o.label}</button>)}
  </div>;
}

/** 卡里能展开的一行：图标、名字、现在的值；点开在底下长出来。能清空的右边有个 ×。 */
export function FoldRow({ icon, label, value, empty = '未设置', open, onOpen, onClear, children }: {
  icon: IconName; label: string; value: string | null; empty?: string; open: boolean; onOpen: (open: boolean) => void; onClear?: (() => void) | undefined; children: ReactNode;
}) {
  const id = useId();
  return <div className="fold-row" data-open={open || undefined}>
    <div className="fold-row-line">
      <button type="button" className="fold-row-head" aria-expanded={open} aria-controls={id} onClick={() => onOpen(!open)}>
        <Icon name={icon} /><span className="fold-row-label">{label}</span>
        {/* 一行放不下就在词之间折行，不省略：日期和时分要看得全。 */}
        <span className="fold-row-value" data-empty={value === null || undefined}>{(value ?? empty).split(/(?<=[ ，年])/).map((word, i) => <Fragment key={i}>{i > 0 && <wbr />}<span>{word.trimEnd()}</span>{word.endsWith(' ') && ' '}</Fragment>)}</span>
        <span className="fold-row-chev"><Icon name="chevron" /></span>
      </button>
      {onClear && value !== null && <button type="button" className="icon-btn fold-row-clear" aria-label={`清除${label}`} title="清除" onClick={onClear}><Icon name="close" /></button>}
    </div>
    <div id={id} className="fold-row-body" inert={!open}><div>{children}</div></div>
  </div>;
}
