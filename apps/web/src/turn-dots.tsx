import { choices } from '@yuan/shared/choices';
import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from 'react';
import type { ChatMessage } from './chat-state.ts';
import { ownWords } from './quote-body.ts';

function turnsOf(messages: readonly ChatMessage[]) {
  const turns: { id: string; title: string; at?: string | undefined; answer: string }[] = [];
  for (const m of messages) {
    if (m.reaction_to || m.handoff) continue;
    if (m.actor === 'banz') {
      turns.push({ id: m.event_id, title: ownWords(m.text).slice(0, 160) || '附件消息', at: m.occurred_at, answer: '' });
    } else if (m.actor === 'yuan' && !m.proactive && !m.report_tickets && !m.report_about) {
      const last = turns.at(-1);
      if (last && !last.answer) last.answer = choices(m.text).text.slice(0, 240);
    }
  }
  return turns;
}

/** 正在滑的东西此刻离它该在的地方多远。 */
const offBy = (el: HTMLElement) => new DOMMatrix(getComputedStyle(el).transform).m42;
/** 从差 from 的地方滑回原位；滑多久、怎么滑在 chat.css。 */
const glide = (el: HTMLElement, from: number) => {
  el.style.transition = 'none';
  el.style.transform = `translateY(${from}px)`;
  void el.offsetHeight;
  el.style.transition = '';
  el.style.transform = '';
};

type Props = {
  messages: readonly ChatMessage[];
  logRef: RefObject<HTMLDivElement | null>;
  older: boolean;
  newer: boolean;
  load: (dir: 'older' | 'newer') => void;
  jump: (id: string) => void;
};

export function TurnDots({ messages, logRef, older, newer, load, jump }: Props) {
  const turns = useMemo(() => turnsOf(messages), [messages]);
  const rail = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState('');
  const list = useRef<HTMLDivElement>(null);
  const now = useRef<HTMLElement>(null);
  // 点了露着的头一颗或末一颗：翻一页，它滑到对面那头。had 是点的时候有几轮，读到新的才翻。
  const [flip, setFlip] = useState<{ id: string; dir: 'older' | 'newer'; had: number } | null>(null);
  // 翻页时黑点当场落到点的那颗上，跟着整条滑；换一个 key 让它重新冒出来。
  const [landed, setLanded] = useState(0);
  const last = useRef<{ first: string; active: string } | null>(null);
  // 露着的是第几颗到第几颗。
  const [seen, setSeen] = useState({ from: 0, to: 0 });
  const [peek, setPeek] = useState<{ id: string; offset: number } | null>(null);
  const index = peek ? turns.findIndex(t => t.id === peek.id) : -1;
  const preview = turns[index];

  useLayoutEffect(() => {
    const log = logRef.current;
    if (!log || !turns.length) return;
    const nodes = turns.map(t => document.getElementById('message-' + t.id));
    // 跳转沿用 reveal 的居中定位。贴底时最后一问可能到不了中线。
    const sync = () => {
      const middle = log.getBoundingClientRect().top + log.clientHeight / 2;
      let lo = 0;
      let hi = turns.length;
      if (log.scrollHeight - log.scrollTop - log.clientHeight <= 1) lo = hi;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if ((nodes[mid]?.getBoundingClientRect().top ?? Infinity) <= middle + 1) lo = mid + 1;
        else hi = mid;
      }
      setActive(turns[Math.max(0, lo - 1)]?.id ?? '');
    };
    sync();
    log.addEventListener('scroll', sync);
    const observer = new ResizeObserver(sync);
    observer.observe(log);
    if (log.firstElementChild) observer.observe(log.firstElementChild);
    return () => { log.removeEventListener('scroll', sync); observer.disconnect(); };
  }, [turns, logRef]);

  const at = turns.findIndex(t => t.id === active);
  const look = () => {
    const box = rail.current;
    const row = now.current?.offsetHeight;
    if (!box || !row) return;
    const from = Math.round(box.scrollTop / row);
    const to = from + Math.round(box.clientHeight / row) - 1;
    setSeen(s => s.from === from && s.to === to ? s : { from, to });
  };
  // 眼前那颗露着就不动；翻页、跟着正文走出去了才滑。上面补进来旧的，露着的几颗留在原地。
  useLayoutEffect(() => {
    const box = rail.current;
    const dots = list.current;
    const mark = now.current;
    if (!box || !dots || !mark || at < 0) return;
    const row = mark.offsetHeight;
    const rows = Math.round(box.clientHeight / row);
    const was = last.current;
    const added = was ? turns.findIndex(t => t.id === was.first) : -1;
    const before = box.scrollTop + Math.max(0, added) * row;
    let top = Math.max(Math.min(before, at * row), (at + 1 - rows) * row);
    if (flip) {
      const i = turns.findIndex(t => t.id === flip.id);
      const back = flip.dir === 'older';
      const enough = (back ? i : turns.length - 1 - i) >= rows - 1 || !(back ? older : newer) || turns.length > flip.had;
      if (i < 0) setFlip(null);
      else if (enough) { setFlip(null); top = (back ? i + 1 - rows : i) * row; }
      else load(flip.dir);
    }
    const listOff = offBy(dots);
    const markOff = offBy(mark);
    box.scrollTop = top;
    if (was && added >= 0) {
      const slid = box.scrollTop - before;
      if (slid !== 0) glide(dots, slid + listOff);
      const old = turns.findIndex(t => t.id === was.active);
      if (old >= 0 && old !== at && flip?.id !== active) glide(mark, (old - at) * row + markOff);
    }
    last.current = { first: (turns[0] as { id: string }).id, active };
    look();
  }, [at, turns, flip]);

  if (turns.length === 0 || (turns.length < 2 && !older)) return null;
  const above = seen.from > 0 || older;
  const under = seen.to < turns.length - 1 || newer;
  // 那头还有：边上两颗一级级小下去。
  const edge = (i: number) => (above && i - seen.from < 2 && i >= seen.from) ? i - seen.from + 1
    : (under && seen.to - i < 2 && i <= seen.to) ? seen.to - i + 1 : undefined;
  const pick = (id: string, i: number) => {
    setPeek(null);
    const dir = above && i === seen.from ? 'older' : under && i === seen.to ? 'newer' : null;
    setFlip(dir && { id, dir, had: turns.length });
    if (dir) { setActive(id); if (id !== active) setLanded(n => n + 1); }
    jump(id);
  };
  const show = (id: string, el: HTMLElement) => {
    const box = rail.current;
    if (box) setPeek({ id, offset: el.offsetTop + el.offsetHeight / 2 - box.scrollTop - box.clientHeight / 2 });
  };
  return <nav className="turn-dots" aria-label="对话跳转" onMouseLeave={() => setPeek(null)}
    onKeyDown={e => { if (e.key === 'Escape') setPeek(null); }}>
    <div className="turn-track" ref={rail} onScroll={look}><div className="turn-list" ref={list}>
      {turns.map((t, i) => <button type="button" key={t.id} aria-label={`跳到第 ${i + 1} 轮，${t.title}`}
        aria-current={active === t.id ? 'location' : undefined} data-edge={edge(i)}
        onMouseEnter={e => show(t.id, e.currentTarget)} onMouseLeave={() => setPeek(null)}
        onFocus={e => { if (e.currentTarget.matches(':focus-visible')) show(t.id, e.currentTarget); }}
        onBlur={() => setPeek(null)}
        onClick={() => pick(t.id, i)}><span /></button>)}
      <i key={landed} className="turn-now" data-landed={landed > 0 || undefined} ref={now} aria-hidden="true" style={{ '--at': at } as CSSProperties} />
    </div></div>
    {preview && peek && <div className="turn-peek" role="tooltip" style={{ top: `calc(50% + ${peek.offset}px)` }}>
      <strong>{preview.title}</strong>
      {preview.answer && <p>{preview.answer}</p>}
      <small>第 {index + 1} / {turns.length} 轮{preview.at && <time>{new Date(preview.at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</time>}</small>
    </div>}
  </nav>;
}
