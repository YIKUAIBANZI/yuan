// 网页快照给模型看多少：和它上次看到的比，变得少就只给变化，否则给整页的开头。core 自己判断用的始终是整页，不经过这里。
import { headLines } from './clip.ts';

const LIMIT = 8_000;
const OPEN = '### Snapshot\n```yaml\n';
// 点名要看这一页，或换到了另一个标签页：给整页，不拿上一份比。
const ANEW = new Set(['browser_snapshot', 'use_tab', 'open_tab']);

/** 快照那段 yaml 和它前后的文字；没有快照的回 undefined。 */
function split(text: string): { before: string; yaml: string; after: string } | undefined {
  const at = text.indexOf(OPEN);
  if (at < 0) return undefined;
  const from = at + OPEN.length;
  const end = text.indexOf('\n```', from);
  return end < 0 ? { before: text.slice(0, at), yaml: text.slice(from), after: '' }
    : { before: text.slice(0, at), yaml: text.slice(from, end), after: text.slice(end + 4) };
}
export const hasPage = (text: string) => text.includes(OPEN);
const urlOf = (text: string) => /^- Page URL: ([^#\n]+)/m.exec(text)?.[1];

type Row = { line: string; indent: number; up: number; ref?: string; owner?: string; key: string };
/** 没有编号的行（纯文字、/url）带上它所在元素的编号当身份：同一句话从一项挪到另一项也算变了。 */
function rowsOf(yaml: string): Row[] {
  const rows: Row[] = [];
  const open: number[] = [];
  for (const line of yaml.split('\n')) {
    const indent = line.length - line.trimStart().length;
    while (open.length && (rows[open.at(-1) as number] as Row).indent >= indent) open.pop();
    const up = open.at(-1) ?? -1;
    const parent = rows[up];
    const owner = parent?.ref ?? parent?.owner;
    // 只认名字后面那串属性里的编号，网页自己写的字里有 [ref=e5] 不算。
    const ref = /\[ref=(\w+)\]/.exec(/^\s*- '?[\w-]+(?: "(?:[^"\\]|\\.)*")?((?: \[[^\]]*\])*)/.exec(line)?.[1] ?? '')?.[1];
    open.push(rows.length);
    rows.push({ line, indent, up, key: ref ? line : `${owner ?? ''}\0${line}`, ...(ref && { ref }), ...(owner && { owner }) });
  }
  return rows;
}

/** 两份快照差在哪。换了先后次序的说不清「其余没变」，回 undefined。 */
function changes(old: string, now: string): { fresh: string; gone: string } | undefined {
  const [was, rows] = [rowsOf(old), rowsOf(now)];
  const left = new Map<string, number>();
  for (const { key } of was) left.set(key, (left.get(key) ?? 0) + 1);
  const fresh: string[] = [];
  const shown = new Set<number>();
  const kept: string[] = [];
  rows.forEach((row, i) => {
    const n = left.get(row.key) ?? 0;
    if (n) { left.set(row.key, n - 1); if (row.ref) kept.push(row.ref); return; }
    if (row.up >= 0 && !shown.has(row.up)) {
      const parent = rows[row.up] as Row;
      // 中间跳过了几层：不隔开的话，缩进会让它看着像上一段里的。
      if (fresh.length && !shown.has(parent.up)) fresh.push('…');
      shown.add(row.up);
      fresh.push(parent.line);
    }
    shown.add(i);
    fresh.push(row.line);
  });
  const refs = new Set(rows.flatMap((r) => r.ref ?? []));
  const gone: string[] = [];
  let at = 0;
  for (const { key, ref, owner, line } of was) {
    const n = left.get(key) ?? 0;
    if (!n) { if (ref && kept[at++] !== ref) return undefined; continue; }
    left.set(key, n - 1);
    if (ref && refs.has(ref)) continue;
    gone.push(`${line.trim()}${!ref && owner && refs.has(owner) ? `（原来在 ${owner} 里）` : ''}`);
  }
  return { fresh: fresh.join('\n'), gone: gone.join('\n') };
}

/**
 * 给模型的那份。text 是这次的结果（整页已展开）；before 是上次给它看过的那份结果，没有就不比；
 * part：只读了页面的一块；save 存全文、回路径，要截断时才调。
 */
export function pageView(o: { text: string; tool: string; before?: string; part?: boolean; save: (text: string) => string }): string {
  if (o.tool === 'browser_find') {
    const found = headLines(o.text, LIMIT);
    return found.length === o.text.length ? o.text : `${found}\n（搜到的共 ${o.text.length} 字，后面没给；换个更准的词再搜）`;
  }
  const page = split(o.text);
  if (!page) return o.text;
  const { before, yaml, after } = page;
  const old = o.before !== undefined && !ANEW.has(o.tool) && urlOf(o.before) === urlOf(o.text) ? split(o.before) : undefined;
  const diff = old && changes(old.yaml, yaml);
  if (diff) {
    const { fresh, gone } = diff;
    if (!fresh && !gone) return `${before}### Snapshot\n页面没变化，之前的编号照用${after}`;
    const size = fresh.length + gone.length;
    if (size <= LIMIT && size < yaml.length / 2) return `${before}### Snapshot\n页面其余没变，之前的编号照用。${
      fresh && `新的和改过的（连着它上一级那行）：\n\`\`\`yaml\n${fresh}\n\`\`\``}${gone && `${fresh && '\n'}没了：\n\`\`\`yaml\n${gone}\n\`\`\``}${after}`;
  }
  if (yaml.length <= LIMIT) return o.text;
  return `${before}${OPEN}${headLines(yaml, LIMIT)}\n\`\`\`\n（${o.part ? '这一块' : '整页'}共 ${yaml.length} 字，后面没给。找东西用 browser_find，看一块用 browser_snapshot 带 target，要通读就 read_file ${o.save(o.text)}）${after}`;
}
