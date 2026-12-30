import { useEffect, useState } from 'react';
import { excerpt } from './format.ts';
import type { Read } from './settings/use-settings.ts';
import { shortTime } from './side-rows.tsx';
import { Signal } from './signal.tsx';
import './styles/bridge.css';

import { Mark, names, type Contact } from './bridge-mark.tsx';
export { names };
export type Target = keyof typeof names;
export const targets = Object.keys(names) as Target[];

type Preview = { contact?: Contact; last?: { text: string; at: number; state: string }; drafts: number };

export function BridgeRows({ read, current, open }: { read: Read; current: string; open: (t: Target) => void }) {
  const [rows, setRows] = useState<Partial<Record<Target, Preview>>>({});
  useEffect(() => {
    let request: AbortController | undefined;
    const load = async () => {
      if (document.hidden) return;
      request?.abort();
      const next = request = new AbortController();
      try {
        const response = await read('/api/bridge/contacts', { signal: next.signal });
        if (response.ok) {
          const data = await response.json();
          if (!next.signal.aborted) setRows(data);
        }
      } catch { /* 联系人仍可打开，详情页显示连接错误。 */ }
    };
    void load();
    const timer = window.setInterval(load, 12000);
    window.addEventListener('yuan:bridge', load);
    document.addEventListener('visibilitychange', load);
    return () => {
      request?.abort(); window.clearInterval(timer);
      window.removeEventListener('yuan:bridge', load);
      document.removeEventListener('visibilitychange', load);
    };
  }, [read]);
  return <section className="side-group" aria-label="外部 AI">
    <h2 className="side-group-title">外部 AI</h2>
    {targets.map(t => {
      const row = rows[t];
      const last = row?.last;
      const person = row?.contact;
      // 说过话就露最后一句；还没说过、没连着的，名字改过也看得出是哪一家。
      const said = person?.state === 'verified' && last ? excerpt(last.text) || last.text : null;
      const status = person?.state === 'waiting' ? '等待回信' : person?.state === 'verified' ? person.greeting || '本机已配对'
        : person?.state === 'expired' || person?.state === 'disconnected' ? '重新连接' : '未连接';
      const id = 'bridge:' + t;
      return <button key={t} type="button" className="side-row" data-conv={id}
        aria-current={current === id ? 'page' : undefined} onClick={() => open(t)} onContextMenu={e => e.stopPropagation()}>
        <Mark target={t} contact={person} />
        <span className="side-row-main">
          <span className="side-row-line"><span className="side-row-name">{person?.name || names[t]}</span>
            {last && <time className="side-row-time">{shortTime(new Date(last.at).toISOString())}</time>}</span>
          <span className="side-row-line"><span className="side-row-sub">{row?.drafts ? row.drafts + ' 项任务待确认' : said ?? (person?.name ? names[t] + ' · ' : '') + status}</span>
            <Signal waiting={row?.drafts ?? 0} fresh={0} /></span>
        </span>
      </button>;
    })}
  </section>;
}
