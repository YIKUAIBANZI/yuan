import { memo } from 'react';
import type { ReactNode } from 'react';
import { useCopied } from './copied.ts';
import { highlight } from './highlight.tsx';
import { Icon } from './icon.tsx';

// 元的话是 Markdown。这里只认聊天里用得上的那部分，直接出 React 节点：
// 不认 HTML，不自动加载图片（图片地址能把读到的东西带出去），链接只放行 http、https、mailto。
// 每段文字都记着它在原文里的位置，流式时好把刚到的那几个字单独包起来做淡入。

type Seg = { text: string; at: number };
type Block =
  | { kind: 'p'; lines: Seg[] }
  | { kind: 'h'; seg: Seg; level: number }
  /** from、to：头一行围栏和最后一行在原文里的位置。 */
  | { kind: 'code'; text: string; lang: string; from: number; to: number }
  | { kind: 'hr' }
  | { kind: 'quote'; blocks: Block[] }
  | { kind: 'alert'; tone: Tone; blocks: Block[] }
  | { kind: 'list'; ordered: boolean; start: number; items: Item[] }
  | { kind: 'table'; head: Seg[]; rows: Seg[][]; right: boolean[] };
/** done：勾选清单里的一条勾没勾；普通清单没有。 */
type Item = { blocks: Block[]; done?: boolean };
// GitHub 的提醒块，五种收成三种：要你动手的、当心的、知道就行的。标题是给主人看的话。
const ALERTS = { important: ['act', '要你处理'], warning: ['care', '当心'], caution: ['care', '当心'], note: ['info', '你该知道'], tip: ['info', '可以试试'] } as const;
type Tone = keyof typeof ALERTS;

const FENCE = /^ {0,3}(```|~~~)\s*([\w+#-]*)/;
const HEADING = /^ {0,3}#{1,6}\s+/;
const RULE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE = /^ {0,3}>\s?/;
const ALERT = /^\s*\[!(note|tip|important|warning|caution)\]\s*/i;
const CHECK = /^\[([ xX])\]\s+/;
// 一格里就是个数（带单位、货币、正负号都算）：整列靠右，位数对得齐。
const NUMBER = /^[−+\-~≈¥$€]?\s?\d[\d.,:]*\s?(?:%|[^\s\d]{1,4})?$/;
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+/;
const DIVIDER = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;
const blank = (seg: Seg | undefined) => seg === undefined || seg.text.trim() === '';
const cut = (seg: Seg, n: number): Seg => ({ text: seg.text.slice(n), at: seg.at + n });

function cells(seg: Seg): Seg[] {
  const out: Seg[] = [];
  let from = seg.text.search(/\S/);
  if (seg.text[from] === '|') from += 1;
  const end = seg.text.replace(/\|?\s*$/, '').length;
  for (let i = from; i <= end; i++) {
    if (i < end && seg.text[i] !== '|') continue;
    const raw = seg.text.slice(from, i); const lead = raw.length - raw.trimStart().length;
    out.push({ text: raw.trim(), at: seg.at + from + lead });
    from = i + 1;
  }
  return out;
}

function parse(lines: Seg[]): Block[] {
  const out: Block[] = [];
  const starts = (i: number) => { const t = lines[i]?.text ?? ''; return FENCE.test(t) || HEADING.test(t) || RULE.test(t) || QUOTE.test(t) || ITEM.test(t); };
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] as Seg;
    if (blank(line)) { i++; continue; }
    // 写给写的人看的注释，不排出来。
    if (line.text.trimStart().startsWith('<!--')) { while (i < lines.length && !(lines[i] as Seg).text.includes('-->')) i++; i++; continue; }
    const fence = FENCE.exec(line.text);
    if (fence) {
      const body: string[] = []; i++;
      // 没等到收尾的围栏（还在流）也当代码块画到末尾。
      while (i < lines.length && !(lines[i] as Seg).text.trimStart().startsWith(fence[1] as string)) { body.push((lines[i] as Seg).text); i++; }
      i++; out.push({ kind: 'code', lang: (fence[2] ?? '').toLowerCase(), text: body.join('\n'), from: line.at, to: (lines[Math.min(i, lines.length) - 1] as Seg).at }); continue;
    }
    const heading = HEADING.exec(line.text);
    if (heading) { const seg = cut(line, heading[0].length); out.push({ kind: 'h', level: line.text.trimStart().search(/[^#]/), seg: { ...seg, text: seg.text.replace(/\s+#*\s*$/, '') } }); i++; continue; }
    if (RULE.test(line.text)) { out.push({ kind: 'hr' }); i++; continue; }
    if (QUOTE.test(line.text)) {
      const inner: Seg[] = [];
      while (i < lines.length && QUOTE.test((lines[i] as Seg).text)) { const l = lines[i] as Seg; inner.push(cut(l, (QUOTE.exec(l.text) as RegExpExecArray)[0].length)); i++; }
      const alert = ALERT.exec((inner[0] as Seg).text);
      if (alert) { inner[0] = cut(inner[0] as Seg, alert[0].length); out.push({ kind: 'alert', tone: (alert[1] as string).toLowerCase() as Tone, blocks: parse(inner) }); continue; }
      out.push({ kind: 'quote', blocks: parse(inner) }); continue;
    }
    const first = ITEM.exec(line.text);
    if (first) {
      const indent = (first[1] as string).length; const ordered = /\d/.test(first[2] as string);
      const items: Item[] = [];
      while (i < lines.length) {
        const head = ITEM.exec((lines[i] as Seg).text);
        if (!head || (head[1] as string).length !== indent || /\d/.test(head[2] as string) !== ordered) break;
        const body: Seg[] = [cut(lines[i] as Seg, head[0].length)]; i++;
        // 这一条的后续：缩进比标记深的行，中间可以隔空行。
        while (i < lines.length) {
          const l = lines[i] as Seg; const depth = l.text.length - l.text.trimStart().length;
          if (blank(l)) { const next = lines[i + 1]; if (blank(next) || (next as Seg).text.length - (next as Seg).text.trimStart().length <= indent) break; body.push(l); i++; continue; }
          if (depth <= indent) break;
          body.push(cut(l, Math.min(depth, indent + 2))); i++;
        }
        const check = ordered ? null : CHECK.exec((body[0] as Seg).text);
        if (check) body[0] = cut(body[0] as Seg, check[0].length);
        items.push({ blocks: parse(body), ...check && { done: check[1] !== ' ' } });
      }
      out.push({ kind: 'list', ordered, start: ordered ? Number.parseInt(first[2] as string, 10) : 1, items }); continue;
    }
    if (line.text.includes('|') && DIVIDER.test(lines[i + 1]?.text ?? '') && (lines[i + 1] as Seg).text.includes('-')) {
      const head = cells(line); const marks = cells(lines[i + 1] as Seg); i += 2;
      const rows: Seg[][] = [];
      while (i < lines.length && !blank(lines[i]) && (lines[i] as Seg).text.includes('|')) { rows.push(cells(lines[i] as Seg)); i++; }
      // 头一列是名目，写的是数字也靠左。
      const right = head.map((_, n) => n > 0 && (/^-+:$/.test(marks[n]?.text ?? '') || (rows.length > 0 && rows.every(row => NUMBER.test((row[n]?.text ?? '').replaceAll('**', ''))))));
      out.push({ kind: 'table', head, rows, right }); continue;
    }
    const para: Seg[] = [line]; i++;
    while (i < lines.length && !blank(lines[i]) && !starts(i)) { para.push(lines[i] as Seg); i++; }
    out.push({ kind: 'p', lines: para });
  }
  return out;
}

const linesOf = (text: string): Seg[] => { let at = 0; return text.split('\n').map(line => { const seg = { text: line, at }; at += line.length + 1; return seg; }); };

/** 原文里哪几段是代码块，连同围栏。编辑器照这个画，和排出来的是同一套算法。 */
export function codeSpans(text: string): { from: number; to: number }[] {
  const find = (blocks: Block[]): { from: number; to: number }[] => blocks.flatMap(b => b.kind === 'code' ? [{ from: b.from, to: b.to }]
    : b.kind === 'list' ? b.items.flatMap(item => find(item.blocks)) : b.kind === 'quote' || b.kind === 'alert' ? find(b.blocks) : []);
  return find(parse(linesOf(text)));
}

const TOKEN = /(`[^`\n]+`)|(!?\[[^\]\n]*\]\([^)\s]+\))|(\*\*(?=\S)[^\n]*?\S\*\*)|(~~(?=\S)[^\n]*?\S~~)|(\*(?=\S)[^*\n]*?\S\*)|(https?:\/\/[^\s<>"'，。；：！？、）】」』]+)/g;
const safe = (url: string) => /^(?:https?:\/\/|mailto:)/i.test(url);
const link = (href: string, children: ReactNode, key: number) => <a key={key} href={href} target="_blank" rel="noreferrer noopener">{children}</a>;

/** 一段不含标记的字：落定的原样给，刚到的按片段包一层，key 用原文位置，字变多了节点也不重建。 */
function plain(seg: Seg, fresh: readonly number[]): ReactNode[] {
  const end = seg.at + seg.text.length;
  const marks = fresh.filter((from, n) => from < end && (fresh[n + 1] ?? Infinity) > seg.at);
  if (marks.length === 0) return seg.text === '' ? [] : [seg.text];
  const out: ReactNode[] = [];
  const head = (marks[0] as number) - seg.at;
  if (head > 0) out.push(seg.text.slice(0, head));
  marks.forEach((from, n) => {
    const a = Math.max(from, seg.at); const b = Math.min(marks[n + 1] ?? end, end);
    if (b > a) out.push(<span key={`f${a}`} className="ink-settle">{seg.text.slice(a - seg.at, b - seg.at)}</span>);
  });
  return out;
}

function inline(seg: Seg, fresh: readonly number[]): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of seg.text.matchAll(TOKEN)) {
    const at = seg.at + m.index;
    out.push(...plain({ text: seg.text.slice(last, m.index), at: seg.at + last }, fresh));
    last = m.index + m[0].length;
    const inner = (skip: number): Seg => ({ text: m[0].slice(skip, -skip), at: at + skip });
    if (m[1]) out.push(<code key={at}>{m[1].slice(1, -1)}</code>);
    else if (m[2]) {
      const parts = /^!?\[([^\]]*)\]\(([^)]+)\)$/.exec(m[2]) as RegExpExecArray;
      const label: Seg = { text: parts[1] || (parts[2] as string), at: at + m[2].indexOf('[') + 1 };
      out.push(safe(parts[2] as string) ? link(parts[2] as string, parts[1] ? inline(label, fresh) : label.text, at) : m[2]);
    } else if (m[3]) out.push(<strong key={at}>{inline(inner(2), fresh)}</strong>);
    else if (m[4]) out.push(<del key={at}>{inline(inner(2), fresh)}</del>);
    else if (m[5]) out.push(<em key={at}>{inline(inner(1), fresh)}</em>);
    else {
      // 句子末尾的标点不算进地址。
      const url = m[0].replace(/[.,;:!?)]+$/, '');
      out.push(link(url, url, at));
      last -= m[0].length - url.length;
    }
  }
  out.push(...plain({ text: seg.text.slice(last), at: seg.at + last }, fresh));
  return out;
}

export function CodeBlock({ text, lang = '', copyable = true }: { text: string; lang?: string; copyable?: boolean }) {
  const [copied, copy] = useCopied();
  return <div className="md-pre" data-lang={lang || undefined}>
    {lang && <span className="md-lang">{lang}</span>}
    <pre><code>{highlight(text, lang)}</code></pre>
    {copyable && <button type="button" className="icon-btn md-copy" aria-label="复制" title="复制" data-copied={copied ? '' : undefined} onClick={() => copy(text)}><Icon name={copied ? 'check' : 'copy'} /></button>}
  </div>;
}

// 仅把整组都是「加粗的时间 + 事项」的回复排成两列。保留行内标记及流式片段在原文里的位置。
const TIME = /^\*\*(?:[01]?\d|2[0-3])[:：][0-5]\d(?:\s*[-–—~～至]\s*(?:[01]?\d|2[0-3])[:：][0-5]\d)?\*\*(?=\s+\S)/;
function timeLine({ blocks, done }: Item, fresh: readonly number[]) {
  const block = blocks[0];
  if (done !== undefined || blocks.length !== 1 || block?.kind !== 'p' || block.lines.length !== 1) return null;
  const line = block.lines[0] as Seg;
  if (!TIME.test(line.text)) return null;
  const [time, ...body] = inline(line, fresh);
  return <li key={line.at}>{time}<span>{body}</span></li>;
}

// 旧回复有时把结论单独写成首段。只提亮现成的短句，不在段内断句。
function hasLead(blocks: Block[]): boolean {
  const first = blocks[0];
  if (first?.kind !== 'p' || first.lines.length !== 1 || blocks[1]?.kind !== 'p') return false;
  const text = first.lines[0]?.text.trim() ?? '';
  return /^[^。！？!?]{1,39}[。！？]$/u.test(text) && text.search(TOKEN) < 0;
}

function render(blocks: Block[], fresh: readonly number[], copyable: boolean, reply = false): ReactNode[] {
  const paragraph = (lines: Seg[]) => lines.flatMap((line, n) => [...(n > 0 ? ['\n'] : []), ...inline(line, fresh)]);
  return blocks.map((block, key) => {
    switch (block.kind) {
      case 'p': return <p key={key} className={reply && key === 0 && hasLead(blocks) ? 'md-lead' : undefined}>{paragraph(block.lines)}</p>;
      case 'h': return <h3 key={key} data-level={block.level}>{inline(block.seg, fresh)}</h3>;
      case 'code': return <CodeBlock key={key} text={block.text} lang={block.lang} copyable={copyable} />;
      case 'hr': return <hr key={key} />;
      case 'quote': return <blockquote key={key}>{render(block.blocks, fresh, copyable)}</blockquote>;
      case 'alert': { const [tone, title] = ALERTS[block.tone]; return <aside key={key} className="md-alert" data-tone={tone}><strong className="md-alert-title">{title}</strong>{render(block.blocks, fresh, copyable)}</aside>; }
      case 'table': return <div key={key} className="md-table"><table>
        <thead><tr>{block.head.map((cell, n) => <th key={n} data-right={block.right[n] || undefined}>{inline(cell, fresh)}</th>)}</tr></thead>
        <tbody>{block.rows.map((row, r) => <tr key={r}>{row.map((cell, n) => <td key={n} data-right={block.right[n] || undefined}>{inline(cell, fresh)}</td>)}</tr>)}</tbody>
      </table></div>;
      case 'list': {
        if (reply && !block.ordered && block.items.length > 1) {
          const rows = block.items.map(item => timeLine(item, fresh));
          if (rows.every(row => row !== null)) return <ul key={key} className="md-times">{rows}</ul>;
        }
        // 只有一段话的条目不再套一层段落，行距才紧。
        const items = block.items.map(({ blocks: item, done }, n) => <li key={n} data-check={done === undefined ? undefined : done ? 'done' : 'open'}>{item.length === 1 && item[0]?.kind === 'p' ? paragraph(item[0].lines) : render(item, fresh, copyable)}</li>);
        return block.ordered ? <ol key={key} style={block.start === 1 ? undefined : { counterReset: `item ${block.start - 1}` }}>{items}</ol> : <ul key={key}>{items}</ul>;
      }
    }
  });
}

const NONE: readonly number[] = [];
/** fresh：还没落定的片段在原文里的起点（升序），只有流式那一条会给。
 *  copyable：代码块带不带复制钮；文档缩略图整张卡就是一个按钮，里面不能再套按钮。 */
export const Markdown = memo(function Markdown({ text, fresh = NONE, copyable = true, reply = false }: { text: string; fresh?: readonly number[]; copyable?: boolean; reply?: boolean }) {
  return <div className="md">{render(parse(linesOf(text.replaceAll('\r\n', '\n'))), fresh, copyable, reply)}</div>;
});
