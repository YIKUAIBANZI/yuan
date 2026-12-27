import { useState } from 'react';
import { Icon } from './icon.tsx';

export type Rating = 'praise' | 'reject';
type Read = (path: string, init?: RequestInit) => Promise<Response>;

/** 👍 / 👎：再点一次同一个就是收回。 */
export function Rate({ value, onRate, className }: { value: Rating | null; onRate: (next: Rating | null) => void; className: string }) {
  const button = (kind: Rating, label: string) =>
    <button type="button" className="rate-btn" aria-label={label} aria-pressed={value === kind} onClick={() => onRate(value === kind ? null : kind)}><Icon name={kind === 'praise' ? 'thumbUp' : 'thumbDown'} /></button>;
  return <span className={className} role="group" aria-label="评价" data-rated={value ?? undefined}>{button('praise', '好')}{button('reject', '不好')}</span>;
}

export function sendRating(read: Read, kind: 'reply' | 'result', id: string, signal: Rating | null): Promise<Response> {
  return read('/api/feedback', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ target_kind: kind, target_id: id, signal }) });
}

/** 结果卡底部的评价：先按下，core 没收下再弹回去。 */
export function ResultRate({ read, taskId, initial }: { read: Read; taskId: string; initial: Rating | null }) {
  const [value, setValue] = useState(initial);
  const rate = async (next: Rating | null) => {
    setValue(next);
    if (!(await sendRating(read, 'result', taskId, next)).ok) setValue(value);
  };
  return <Rate className="rate result-rate" value={value} onRate={next => void rate(next)} />;
}
