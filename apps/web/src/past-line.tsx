import { useState } from 'react';
import { Icon } from './icon.tsx';
import { Markdown } from './markdown.tsx';

export type PastItem = { id: string; turn: string | undefined; at: string | undefined; time: string | null; text: string; /** 主人点在这句上的表情。 */ reactions: readonly string[] };

// 展开着的那几句。放在组件外：往上翻出更早的一页，这组的第一句会换、整行重新挂载，开着的不能自己合上。
const opened = new Set<string>();

/** 过去了的中途汇报折成的一行，和步骤行同一个样子；点开是原来的各句和时间。 */
export function PastLine({ title, count, items }: { title: string | null; count: string; items: PastItem[] }) {
  const [open, setOpen] = useState(() => items.some(i => opened.has(i.id)));
  const toggle = () => { for (const { id } of items) if (open) opened.delete(id); else opened.add(id); setOpen(!open); };
  return <div className="steps past">
    <button type="button" className="steps-line" aria-expanded={open} onClick={toggle}>
      {title !== null && <><span className="steps-text">{title}</span><span aria-hidden="true">·</span></>}
      <span className="past-count">{count}</span>
      <span className="steps-chevron" aria-hidden="true"><Icon name="chevron" /></span>
    </button>
    <div className="fold" data-open={open ? '' : undefined} inert={!open}><div>
      <ul className="past-list">
        {items.map(i => <li key={i.id} id={`message-${i.id}`} className="past-item" tabIndex={-1} data-view-turn={i.turn}>
          <time dateTime={i.at}>{i.time}</time>
          <div>
            <div data-message-text=""><Markdown text={i.text} /></div>
            {i.reactions.length > 0 && <p className="past-reactions">{i.reactions.map(e => <span key={e} className="msg-reaction" role="img" aria-label={`你的回应 ${e}`}>{e}</span>)}</p>}
          </div>
        </li>)}
      </ul>
    </div></div>
  </div>;
}
