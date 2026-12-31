// 用量页的三条上限：每个任务、每天、每月，各一把尺子，拖圆钮改。
import { useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';
import type { UsageLimitsRequest, UsageResponse } from '@yuan/shared';
import { tokenText, usdAxis, usdText } from './usage-format.ts';

export const LIMITS_LABEL = '用量上限';

export function Limits({ data, onLimit }: { data: UsageResponse; onLimit: (body: UsageLimitsRequest) => void }) {
  const { ticket, day, month } = data.limits;
  return <section className="usage-block usage-limits" aria-label={LIMITS_LABEL} data-setting="limits">
    <h3 className="usage-h">{LIMITS_LABEL}</h3>
    <Ruler label="每个任务" limit={{ ...ticket, cap: ticket.tokens }} text={tokenText} onSet={cap => onLimit({ ticket: cap })} />
    <Ruler label="每天" limit={{ ...day, cap: day.tokens }} text={tokenText} onSet={cap => onLimit({ day: cap })} />
    <Ruler label="每月" limit={{ ...month, cap: month.usd }} text={usdAxis} usedText={usdText} onSet={cap => onLimit({ month: cap })}
      note={month.unpriced_tokens > 0 ? `${tokenText(month.unpriced_tokens)} 词元无单价` : undefined} />
  </section>;
}

/** 一条尺子：实心那段是已经用掉的，圆钮是上限。拖圆钮或按左右键改，拖到最右是不设。单位由 text 写出来（词元或美元），note 是没算进去的那些。 */
function Ruler({ label, limit, text, usedText = text, note, onSet }: { label: string; limit: { cap: number | null; max: number; step: number; used: number };
  text: (n: number) => string; usedText?: (n: number) => string; note?: string | undefined; onSet: (cap: number | null) => void }) {
  const track = useRef<HTMLDivElement>(null);
  const [live, setLive] = useState<number | null | undefined>(undefined);
  const value = live === undefined ? limit.cap : live;
  const steps = Math.round(limit.max / limit.step);
  /** 指针在尺子上的位置换成上限：最后一格是不设。 */
  const at = (x: number): number | null => {
    const r = track.current?.getBoundingClientRect();
    if (!r) return value;
    const n = Math.round(Math.min(Math.max((x - r.left) / r.width, 0), 1) * (steps + 1));
    return n > steps ? null : Math.max(1, n) * limit.step;
  };
  const down = (event: ReactPointerEvent) => {
    if (event.button !== 0) return;
    event.preventDefault();
    track.current?.querySelector<HTMLElement>('[role=slider]')?.focus();
    let next = at(event.clientX);
    setLive(next);
    const move = (e: PointerEvent) => { next = at(e.clientX); setLive(next); };
    const up = () => {
      window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); window.removeEventListener('pointercancel', up);
      setLive(undefined);
      if (next !== limit.cap) onSet(next);
    };
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', up); window.addEventListener('pointercancel', up);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
    if (step === 0) return;
    event.preventDefault();
    const n = (limit.cap === null ? steps + 1 : Math.round(limit.cap / limit.step)) + step;
    if (n < 1 || n > steps + 1) return;
    onSet(n > steps ? null : n * limit.step);
  };
  const scale = (n: number) => Math.min(n / limit.max, 1) * steps / (steps + 1);
  const word = value === null ? '不限' : text(value);
  const over = value !== null && limit.used > value;
  return <div className="ruler" data-ruler={label} data-over={over ? '' : undefined} data-live={live !== undefined ? '' : undefined}>
    <span className="ruler-label">{label}</span>
    <span className="ruler-value"><span className="ruler-used-num">{usedText(limit.used)}</span><span className="ruler-of">/</span>{word}{note && <span className="ruler-note">{note}</span>}</span>
    <div ref={track} className="ruler-track" onPointerDown={down} style={{ '--used': value === null ? scale(limit.used) : Math.min(limit.used / value, 1) * scale(value), '--at': value === null ? 1 : scale(value) } as CSSProperties}>
      <i className="ruler-rail" aria-hidden="true" />
      <i className="ruler-used" aria-hidden="true" />
      <span className="ruler-tick" role="slider" tabIndex={0} aria-label={`${label}的上限`} aria-valuemin={limit.step} aria-valuemax={limit.max + limit.step}
        aria-valuenow={value ?? limit.max + limit.step} aria-valuetext={word} onKeyDown={onKeyDown} />
    </div>
  </div>;
}
