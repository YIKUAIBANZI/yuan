import type { ReactNode } from 'react';
import type { MessageEntity } from '@yuan/shared';

type Part = { quote: boolean; text: string; gap: boolean; offset: number };

/** 主人气泡里的字：`> ` 开头的行画成引用（不显示这两个字符），其余照原样。没有引用就原样返回字符串。
 *  这句是回复某一句的（onQuote）：引用点了回到那句。 */
export function QuotedText({ text, onQuote, entities }: { text: string; onQuote?: () => void; entities?: MessageEntity[] }): ReactNode {
  const render = (value: string, offset: number): ReactNode => {
    const hits = entities?.filter((e) => e.type !== 'command' && e.offset >= offset && e.offset + e.length <= offset + value.length).sort((a, b) => a.offset - b.offset) ?? [];
    if (!hits.length) return value;
    const parts: ReactNode[] = [];
    let pos = 0;
    for (const e of hits) {
      const start = e.offset - offset;
      if (start < pos) continue;
      parts.push(value.slice(pos, start), <span key={e.offset} className="msg-entity" data-kind={e.type}>{value.slice(start, start + e.length)}</span>);
      pos = start + e.length;
    }
    parts.push(value.slice(pos));
    return parts;
  };
  const lines = text.split('\n');
  if (!lines.some(l => l.startsWith('> '))) return render(text, 0);
  const parts: Part[] = [];
  // 空行不画成空行，记成下一块上面的一段间距，和引用块的间距一个节奏。
  let gap = false;
  let offset = 0;
  for (const line of lines) {
    const lineOffset = offset; offset += line.length + 1;
    if (line.trim() === '') { gap = parts.length > 0; continue; }
    const quote = line.startsWith('> ');
    const last = parts.at(-1);
    if (!quote && last && !last.quote && !gap) last.text += `\n${line}`;
    else parts.push({ quote, text: quote ? line.slice(2) : line, gap, offset: lineOffset });
    gap = false;
  }
  return parts.map((p, i) => p.quote && onQuote
    ? <button key={i} type="button" className="msg-quote msg-quote-jump" data-gap={p.gap || undefined} onClick={onQuote}>{p.text}</button>
    : <span key={i} className={p.quote ? 'msg-quote' : 'msg-line'} data-gap={p.gap || undefined}>{p.quote ? p.text : render(p.text, p.offset)}</span>);
}
