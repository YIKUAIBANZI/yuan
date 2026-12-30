// 记忆页的「近期」：元随手记的安排、近况和提醒。行本身点了没地方去，只有行尾两个动作。
import { useState } from 'react';
import type { RecentView } from '@yuan/shared';
import { WEEK } from './schedule-text.ts';
import { command, type BoardRead } from './task-thread.tsx';
import { formatThreadTime } from './thread-state.ts';

/** on_date 是本地日子 YYYY-MM-DD：按本地日历算周几。 */
const day = (date: string) => {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  return `${date.slice(5)} 周${WEEK[new Date(y, m - 1, d).getDay()]}`;
};

function subLine(r: RecentView): string {
  const when = r.on_date ? [day(r.on_date), r.at_time, r.end_date && `到 ${r.end_date.slice(5)}`].filter(Boolean).join(' ') : '';
  return [when, r.remind_at && `提醒 ${formatThreadTime(r.remind_at)}`, r.topic].filter(Boolean).join(' · ');
}

export function RecentsGroup({ recents, read, onClosed }: { recents: RecentView[]; read: BoardRead; onClosed: (id: string) => void }) {
  return <section className="ws-group" aria-label="近期">
    <h3 className="ws-group-title">近况<span className="ws-count">{recents.length}</span></h3>
    <ul className="ws-rows">{recents.map(r => <RecentRow key={r.id} recent={r} read={read} onClosed={() => onClosed(r.id)} />)}</ul>
  </section>;
}

function RecentRow({ recent, read, onClosed }: { recent: RecentView; read: BoardRead; onClosed: () => void }) {
  const [error, setError] = useState('');
  const close = async (verb: 'done' | 'drop') => {
    setError('');
    try { await command(read, `/api/recents/${recent.id}/${verb}`, {}); onClosed(); } catch (e) { setError((e as Error).message); }
  };
  const sub = subLine(recent);
  return <li data-recent={recent.id}>
    <div className="wait-row">
      <div className={sub ? 'ws-row ws-row-two' : 'ws-row'}>
        <span className="ws-row-lines"><span className="ws-row-title">{recent.text}</span>{sub && <span className="ws-row-sub">{sub}</span>}</span>
      </div>
      <span className="wait-acts">
        <button type="button" className="link-btn" onClick={() => void close('drop')}>{recent.remind_at ? '移除并取消提醒' : '移除'}</button>
      </span>
    </div>
    {error && <p className="form-error" role="alert">{error}</p>}
  </li>;
}
