// 文档编辑器的规矩：一行是什么、哪些记号不给看、回车退格和工具栏怎么改。磁盘上一直是原样的 Markdown，这里只算改哪几个字。
// 不碰界面，好单测；怎么画在 doc-view.tsx。
import { EditorSelection, MapMode, findClusterBreak } from '@codemirror/state';
import type { ChangeSpec, EditorState, Line, StateCommand, Text, Transaction } from '@codemirror/state';
import { codeSpans } from './markdown.tsx';

/** memory：记忆里的档案、偏好。只有分组标题和一条一条，条目后面带着看不见的编号和出处。 */
export type DocMode = 'doc' | 'memory';
export type Shape = {
  kind: 'h' | 'li' | 'quote' | 'code' | 'rule' | 'p' | 'blank';
  level: number;
  ordered: boolean;
  /** 列表缩进到第几层。 */
  depth: number;
  marker: string;
  /** 正文前面、后面那两截记号的分界，从行首数。 */
  lead: number; tail: number;
  id?: string; status?: string;
  /** 正文就是以「[状态]」开头的：元在前面垫了一个反斜线，算在 lead 里不给看。 */
  padded?: boolean;
  /** 被后来那条顶掉的旧记忆：整行不给看，原样留在文件里。 */
  gone: boolean;
};
type Span = { from: number; to: number };
export type Mark = { kind: 'strong' | 'em' | 'del' | 'code' | 'link'; open: Span; close: Span };

const HEADING = /^ {0,3}(#{1,6})\s+/;
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+/;
// 记忆里的编号保存时换成「- 」，所以只认两位以内的；更长的是主人写的数，比如年份。
const MEMORY_ITEM = /^(\s*)([-*+]|\d{1,2}[.)])\s+/;
const QUOTE = /^ {0,3}>\s?/;
const RULE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
const STATUS = /^\[(stated|confirmed|proposed|clue|external|superseded→[0-9A-Z]+)\] ?/;
// 和 core 的 memory/format.ts 一个认法。
const PADDED = /^\\(?=\\*\[(?:stated|confirmed|proposed|clue|external|superseded→[0-9A-Z]+)\] )/;
const NOTE = /\s*<!--\s*m:(\S+)[\s\S]*?-->\s*$/;

function shapeOf(text: string, mode: DocMode): Shape {
  const base = { level: 0, ordered: false, depth: 0, marker: '', lead: 0, tail: text.length, gone: false };
  if (text.trim() === '') return { ...base, kind: 'blank' };
  if (RULE.test(text)) return { ...base, kind: 'rule' };
  const heading = HEADING.exec(text);
  if (heading) return { ...base, kind: 'h', level: (heading[1] as string).length, lead: heading[0].length };
  const item = (mode === 'memory' ? MEMORY_ITEM : ITEM).exec(text);
  if (item) {
    const marker = item[2] as string;
    const li: Shape = { ...base, kind: 'li', ordered: /\d/.test(marker), marker, depth: Math.floor((item[1] as string).length / 2), lead: item[0].length };
    if (mode === 'doc') return li;
    const note = NOTE.exec(text);
    // 手打的少个空格也算状态，收拾时补上；元写过的行空格从来不少，少了就是正文。
    const found = STATUS.exec(text.slice(li.lead));
    const status = note && !found?.[0].endsWith(' ') ? null : found;
    // 编号前那个空格是元加的，不算正文。
    const padded = PADDED.test(note ? text.slice(li.lead, text.indexOf('<!--', note.index) - 1) : text.slice(li.lead));
    const lead = li.lead + (status?.[0].length ?? Number(padded));
    return { ...li, lead, ...padded && { padded }, tail: note ? Math.max(note.index, lead) : text.length, gone: status?.[1]?.startsWith('superseded') ?? false,
      ...note && { id: note[1] as string }, ...status && { status: status[1] as string } };
  }
  const quote = QUOTE.exec(text);
  if (quote) return { ...base, kind: 'quote', lead: quote[0].length };
  return { ...base, kind: 'p' };
}

const known: Record<DocMode, WeakMap<Text, Shape[]>> = { doc: new WeakMap(), memory: new WeakMap() };
/** 每一行是什么，下标是行号减一。 */
export function shapes(doc: Text, mode: DocMode): Shape[] {
  const had = known[mode].get(doc);
  if (had) return had;
  const code = new Set<number>();
  if (mode === 'doc') for (const { from, to } of codeSpans(doc.toString())) for (let n = doc.lineAt(from).number; n <= doc.lineAt(to).number; n++) code.add(n);
  const out = Array.from(doc.iterLines(), (text, i): Shape => code.has(i + 1) ? { kind: 'code', level: 0, ordered: false, depth: 0, marker: '', lead: 0, tail: text.length, gone: false } : shapeOf(text, mode));
  known[mode].set(doc, out);
  return out;
}

const INLINE = /(`[^`\n]+`)|(\*\*(?=\S)[^\n]*?\S\*\*(?!\*))|(~~(?=\S)[^\n]*?\S~~)|(\*(?=[^\s*])[^*\n]*?(?<=\S)\*)|(\[[^\]\n]*\]\([^)\s]+\))/g;
/** 一段字里的粗体、斜体这些；at 是这段字在全文的位置。 */
export function marksIn(text: string, at: number): Mark[] {
  const out: Mark[] = [];
  for (const m of text.matchAll(INLINE)) {
    const from = at + m.index; const to = from + m[0].length;
    const kind = m[1] ? 'code' : m[2] ? 'strong' : m[3] ? 'del' : m[4] ? 'em' : 'link';
    const size = kind === 'strong' || kind === 'del' ? 2 : 1;
    const end = kind === 'link' ? m[0].lastIndexOf('](') : m[0].length - size;
    out.push({ kind, open: { from, to: from + size }, close: { from: from + end, to } });
    if (kind !== 'code') out.push(...marksIn(m[0].slice(size, end), from + size));
  }
  return out;
}

const shapeAt = (state: EditorState, mode: DocMode, line: Line) => shapes(state.doc, mode)[line.number - 1] as Shape;
export const lineMarks = (line: Line, shape: Shape) => shape.kind === 'code' || shape.kind === 'rule' ? [] : marksIn(line.text.slice(shape.lead, shape.tail), line.from + shape.lead);
const body = (line: Line, shape: Shape) => line.text.slice(shape.lead, shape.tail);

/** 挨着的、看得见的那一行；step 是 -1 或 1。 */
function beside(state: EditorState, mode: DocMode, line: Line, step: -1 | 1): Line | null {
  for (let n = line.number + step; n >= 1 && n <= state.doc.lines; n += step) if (!shapes(state.doc, mode)[n - 1]?.gone) return state.doc.line(n);
  return null;
}

/** 光标落进藏着的记号里时，挪到正文的头或尾：在那里打字会把记号打散。 */
export function settle(doc: Text, mode: DocMode, pos: number): number {
  const all = shapes(doc, mode);
  let line = doc.lineAt(pos);
  let shape = all[line.number - 1] as Shape;
  while (shape.gone && line.number > 1) { line = doc.line(line.number - 1); shape = all[line.number - 1] as Shape; pos = line.to; }
  return Math.min(Math.max(pos, line.from + shape.lead), line.from + shape.tail);
}

/** 选中的头尾收到看得见的字上：三击会把行尾的换行也选进来，删掉就连带动了下一条。 */
export function snug(doc: Text, mode: DocMode, from: number, to: number): Span {
  const all = shapes(doc, mode);
  const first = doc.lineAt(from); let last = doc.lineAt(to);
  let end = to;
  while (last.number > first.number && (end <= last.from + (all[last.number - 1] as Shape).lead || (all[last.number - 1] as Shape).gone)) { last = doc.line(last.number - 1); end = last.to; }
  const a = settle(doc, mode, from);
  return { from: a, to: Math.max(a, settle(doc, mode, end)) };
}

/** 左右键走到一行的头尾：下一步是上一行的尾、下一行的头，不进藏着的记号。 */
export const step = (mode: DocMode, dir: -1 | 1): StateCommand => ({ state, dispatch }) => {
  const { main } = state.selection;
  const line = state.doc.lineAt(main.head); const shape = shapeAt(state, mode, line);
  if (!main.empty || main.head !== line.from + (dir < 0 ? shape.lead : shape.tail)) return false;
  const next = beside(state, mode, line, dir);
  if (!next) return true;
  const to = shapeAt(state, mode, next);
  dispatch(state.update({ selection: { anchor: next.from + (dir < 0 ? to.tail : to.lead) }, scrollIntoView: true, userEvent: 'select' }));
  return true;
};

/** 从 from 这一行往下，同一层挨着的编号接着 n 往下数。 */
function renumber(state: EditorState, mode: DocMode, from: number, depth: number, n: number): ChangeSpec[] {
  const out: ChangeSpec[] = [];
  for (let i = from; i <= state.doc.lines; i++) {
    const shape = shapes(state.doc, mode)[i - 1] as Shape;
    if (shape.kind !== 'li' || shape.depth < depth) break;
    if (shape.depth > depth) continue;
    if (!shape.ordered) break;
    const line = state.doc.line(i); const at = line.from + line.text.indexOf(shape.marker);
    const next = `${n++}${shape.marker.slice(-1)}`;
    if (next !== shape.marker) out.push({ from: at, to: at + shape.marker.length, insert: next });
  }
  return out;
}

export const enter = (mode: DocMode): StateCommand => ({ state, dispatch }) => {
  const { main } = state.selection;
  if (!main.empty) { const cut = state.update(state.replaceSelection('')); dispatch(cut); return enter(mode)({ state: cut.state, dispatch }); }
  const pos = main.head;
  const line = state.doc.lineAt(pos); const shape = shapeAt(state, mode, line);
  const start = line.from + shape.lead; const end = line.from + shape.tail;
  const put = (changes: ChangeSpec, anchor: number) => { dispatch(state.update({ changes, selection: { anchor }, scrollIntoView: true, userEvent: 'input' })); return true; };
  // 记忆里只有条目可写：空行上回车就地起一条。
  if (mode === 'memory' && shape.kind === 'blank') return put({ from: line.from, to: line.to, insert: '- ' }, line.from + 2);
  if (shape.kind === 'code' || shape.kind === 'p' || shape.kind === 'blank' || shape.kind === 'rule') return put({ from: pos, insert: '\n' }, pos + 1);
  // 空着的一条再回车：不列了，变回普通一行。
  if (start === end && shape.kind !== 'h') return put({ from: line.from, to: line.to }, line.from);
  const ordered = shape.kind === 'li' && shape.ordered;
  const n = ordered ? Number.parseInt(shape.marker, 10) : 0;
  const lead = shape.kind === 'quote' ? '> ' : shape.kind === 'li' ? line.text.slice(0, line.text.indexOf(shape.marker)) + (ordered ? `${n + 1}${shape.marker.slice(-1)} ` : `${shape.marker} `) : mode === 'memory' ? '- ' : '';
  // 在开头回车是往上面插一行：这一条连同它的编号原样留着。
  if (pos === start && start < end) {
    const above = shape.kind === 'h' ? '' : ordered ? line.text.slice(0, shape.lead) : lead;
    return put([{ from: line.from, insert: `${above}\n` }, ...ordered ? renumber(state, mode, line.number, shape.depth, n + 1) : []], line.from + above.length);
  }
  const rest = state.sliceDoc(pos, end);
  const cut = rest ? [{ from: pos, to: end }] : [];
  return put([...cut, { from: line.to, insert: `\n${lead}${rest}` }, ...ordered ? renumber(state, mode, line.number + 1, shape.depth, n + 2) : []],
    line.to - rest.length + 1 + lead.length);
};

/** 把 line 并到上一行正文的尾上；空的就整行去掉。只给记忆用：条目后面跟着编号，不能直接接。 */
function join(state: EditorState, line: Line, dispatch: Parameters<StateCommand>[0]['dispatch']): boolean {
  const shape = shapeAt(state, 'memory', line); const text = body(line, shape);
  const above = beside(state, 'memory', line, -1);
  if (!above) {
    if (text === '') dispatch(state.update({ changes: { from: line.from, to: Math.min(line.to + 1, state.doc.length) }, userEvent: 'delete' }));
    return true;
  }
  const to = shapeAt(state, 'memory', above); const at = above.from + to.tail;
  // 条目不并进标题里。
  if (text !== '' && to.kind === 'h') return true;
  dispatch(state.update({
    changes: [...text && to.kind !== 'blank' ? [{ from: at, insert: text }] : [], ...to.kind === 'blank' && text ? [{ from: above.from, to: line.from }] : [{ from: line.from - 1, to: line.to }]],
    selection: { anchor: to.kind === 'blank' && text ? above.from + shape.lead : at }, scrollIntoView: true, userEvent: 'delete',
  }));
  return true;
}

/** 光标贴着粗体这类记号时，删的是记号里外的那个字，不是看不见的记号；删空了连记号一起去掉。 */
function eraseByMark(state: EditorState, mode: DocMode, dir: -1 | 1): ChangeSpec | null {
  const pos = state.selection.main.head;
  const line = state.doc.lineAt(pos); const shape = shapeAt(state, mode, line);
  const marks = lineMarks(line, shape).filter(m => m.kind !== 'link');
  let at = pos;
  // 几层记号套在一起时一路跳过去。
  for (let hit = true; hit;) {
    hit = false;
    for (const m of marks) for (const s of [m.open, m.close]) if (dir < 0 ? s.to === at : s.from === at) { at = dir < 0 ? s.from : s.to; hit = true; }
  }
  if (dir < 0 ? at <= line.from + shape.lead : at >= line.from + shape.tail) return null;
  const other = line.from + findClusterBreak(line.text, at - line.from, dir > 0);
  const [from, to] = dir < 0 ? [other, at] : [at, other];
  const empty = marks.filter(m => m.open.to === from && m.close.from === to);
  if (at === pos && empty.length === 0) return null;
  const outer = empty.reduce((a, m) => ({ from: Math.min(a.from, m.open.from), to: Math.max(a.to, m.close.to) }), { from, to });
  return outer;
}

/** 删选中的：记忆里条目的记号和编号不跟着碎，删空的那条离手时收走。 */
function cut(state: EditorState, mode: DocMode, dispatch: Parameters<StateCommand>[0]['dispatch']): boolean {
  if (mode === 'doc') return false;
  const { from, to } = snug(state.doc, mode, state.selection.main.from, state.selection.main.to);
  dispatch(state.update({ changes: { from, to }, selection: { anchor: from }, scrollIntoView: true, userEvent: 'delete.selection' }));
  return true;
}

export const backspace = (mode: DocMode): StateCommand => ({ state, dispatch }) => {
  const { main } = state.selection;
  if (!main.empty) return cut(state, mode, dispatch);
  const line = state.doc.lineAt(main.head); const shape = shapeAt(state, mode, line);
  const start = line.from + shape.lead;
  if (main.head > start && !lineMarks(line, shape).some(m => m.open.from === start && m.open.to === main.head)) {
    const changes = eraseByMark(state, mode, -1);
    if (!changes) return false;
    dispatch(state.update({ changes, scrollIntoView: true, userEvent: 'delete.backward' }));
    return true;
  }
  if (mode === 'memory' && shape.kind !== 'h') return join(state, line, dispatch);
  if (shape.lead === 0) return false;
  // 标题、列表、引用的开头退格：先变回普通一行；缩进的列表先退一层。
  const indent = shape.kind === 'li' ? line.text.search(/\S/) : 0;
  dispatch(state.update({ changes: { from: line.from, to: indent > 0 ? line.from + Math.min(indent, 2) : start }, userEvent: 'delete.backward' }));
  return true;
};

export const deleteForward = (mode: DocMode): StateCommand => ({ state, dispatch }) => {
  const { main } = state.selection;
  if (!main.empty) return cut(state, mode, dispatch);
  const line = state.doc.lineAt(main.head); const shape = shapeAt(state, mode, line);
  if (main.head < line.from + shape.tail) {
    const changes = eraseByMark(state, mode, 1);
    if (!changes) return false;
    dispatch(state.update({ changes, userEvent: 'delete.forward' }));
    return true;
  }
  const next = beside(state, mode, line, 1);
  if (!next) return true;
  const to = shapeAt(state, mode, next);
  if (mode === 'memory') return to.kind === 'h' ? true : join(state, next, dispatch);
  dispatch(state.update({ changes: { from: line.to, to: next.from + to.lead }, userEvent: 'delete.forward' }));
  return true;
};

/** ⌘⌫：删到正文开头，记号留着。 */
export const deleteToStart = (mode: DocMode): StateCommand => ({ state, dispatch }) => {
  const { main } = state.selection;
  const line = state.doc.lineAt(main.head); const start = line.from + shapeAt(state, mode, line).lead;
  if (!main.empty || main.head <= start) return backspace(mode)({ state, dispatch });
  dispatch(state.update({ changes: { from: start, to: main.head }, userEvent: 'delete.backward' }));
  return true;
};

/** Tab、⇧Tab：列表缩进一层、退一层；不在列表里不接，照常挪焦点。 */
export const indent = (dir: -1 | 1): StateCommand => ({ state, dispatch }) => {
  const lines = touched(state, 'doc');
  if (!lines.some(([, s]) => s.kind === 'li')) return false;
  const changes = lines.flatMap(([line, s]): ChangeSpec[] => s.kind !== 'li' ? [] : dir > 0 ? [{ from: line.from, insert: '  ' }] : [{ from: line.from, to: line.from + Math.min(2, line.text.search(/\S/)) }]);
  dispatch(state.update({ changes, userEvent: 'input.indent' }));
  return true;
};

/** 选中碰到的几行；选了好几行时空行不算。 */
function touched(state: EditorState, mode: DocMode): [Line, Shape][] {
  const { from, to } = state.selection.main;
  const out: [Line, Shape][] = [];
  for (let n = state.doc.lineAt(from).number; n <= state.doc.lineAt(to).number; n++) {
    const line = state.doc.line(n); const shape = shapeAt(state, mode, line);
    if (!shape.gone) out.push([line, shape]);
  }
  return out.length > 1 ? out.filter(([, s]) => s.kind !== 'blank') : out;
}

/** 换行首那截记号；正文后面的编号只跟着条目，换成别的就去掉。 */
function relead(state: EditorState, mode: DocMode, lead: (shape: Shape, n: number) => string, keepTail: boolean): ChangeSpec[] {
  let n = 0;
  return touched(state, mode).flatMap(([line, s]) => {
    if (s.kind === 'code' || s.kind === 'rule') return [];
    return [{ from: line.from, to: line.from + s.lead, insert: lead(s, ++n) }, ...!keepTail && s.tail < line.length ? [{ from: line.from + s.tail, to: line.to }] : []];
  });
}

export const heading = (mode: DocMode, level: number): StateCommand => ({ state, dispatch }) => {
  const off = touched(state, mode).every(([, s]) => s.kind === 'h' && s.level === level);
  dispatch(state.update({ changes: relead(state, mode, () => off ? mode === 'memory' ? '- ' : '' : `${'#'.repeat(level)} `, false), scrollIntoView: true, userEvent: 'input' }));
  return true;
};

export const list = (mode: DocMode, ordered: boolean): StateCommand => ({ state, dispatch }) => {
  const off = touched(state, mode).every(([, s]) => s.kind === 'li' && s.ordered === ordered);
  // 记忆里除了标题就是条目，没有「不是条目」这一说。
  if (off && mode === 'memory') return true;
  dispatch(state.update({ changes: relead(state, mode, (s, n) => off ? '' : `${'  '.repeat(s.depth)}${ordered ? `${n}.` : '-'} ${s.padded ? '\\' : ''}`, true), scrollIntoView: true, userEvent: 'input' }));
  return true;
};

const SIGNS = { strong: '**', em: '*' } as const;
/** 要加粗的几段：每行一段，去掉两头空白；没选中就是光标所在的那个词。 */
function targets(state: EditorState, mode: DocMode): { span: Span; marks: Mark[] }[] {
  const { main } = state.selection;
  const pick = main.empty ? state.wordAt(main.head) : main;
  if (!pick) return [];
  return touched(state, mode).flatMap(([line, s]) => {
    let from = Math.max(pick.from, line.from + s.lead); let to = Math.min(pick.to, line.from + s.tail);
    const text = state.sliceDoc(from, Math.max(from, to));
    from += text.length - text.trimStart().length; to -= text.length - text.trimEnd().length;
    return from < to && s.kind !== 'code' ? [{ span: { from, to }, marks: lineMarks(line, s) }] : [];
  });
}
/** 这一段整个在同一处记号里头。选中的头尾落在记号上也算。 */
const holding = (kind: Mark['kind'], { span, marks }: { span: Span; marks: Mark[] }) => marks.find(m => m.kind === kind && m.open.from <= span.from && m.close.to >= span.to);

export const emphasis = (mode: DocMode, kind: 'strong' | 'em'): StateCommand => ({ state, dispatch }) => {
  const sign = SIGNS[kind];
  const all = targets(state, mode);
  if (all.length === 0) {
    // 光标前后没有字：先放一对记号，接着打的就是粗的。
    const { from, to } = state.selection.main;
    if (from !== to) return true;
    dispatch(state.update({ changes: { from, insert: sign + sign }, selection: { anchor: from + sign.length }, userEvent: 'input' }));
    return true;
  }
  const off = all.every(t => holding(kind, t));
  const seen = new Set<Mark>();
  const changes = all.flatMap((t): ChangeSpec[] => {
    const held = holding(kind, t);
    if (off) return held && !seen.has(held) ? (seen.add(held), [held.open, held.close]) : [];
    if (held) return [];
    // 里面原来就有几处粗的：先去掉，再整段包一层。
    const inner = t.marks.filter(m => m.kind === kind && m.open.from < t.span.to && m.close.to > t.span.from);
    const from = Math.min(t.span.from, ...inner.map(m => m.open.from)); const to = Math.max(t.span.to, ...inner.map(m => m.close.to));
    return [{ from, insert: sign }, ...inner.flatMap(m => [m.open, m.close]), { from: to, insert: sign }];
  });
  const change = state.changes(changes);
  const { main } = state.selection;
  dispatch(state.update({ changes: change, selection: main.empty ? { anchor: change.mapPos(main.head, -1) } : EditorSelection.range(change.mapPos(main.from, 1), change.mapPos(main.to, -1)), userEvent: 'input' }));
  return true;
};

/** 工具栏上哪几颗是按下的。 */
export type Active = { strong: boolean; em: boolean; level: number; ul: boolean; ol: boolean };
export function active(state: EditorState, mode: DocMode): Active {
  const lines = touched(state, mode).map(([, s]) => s);
  const first = lines[0];
  const words = targets(state, mode);
  const inside = (kind: Mark['kind']) => words.length > 0 && words.every(t => holding(kind, t) !== undefined);
  const li = (ordered: boolean) => lines.length > 0 && lines.every(s => s.kind === 'li' && s.ordered === ordered);
  return { strong: inside('strong'), em: inside('em'), level: first && lines.every(s => s.kind === 'h' && s.level === first.level) ? first.level : 0, ul: li(false), ol: li(true) };
}

/** 记忆文件开头那截（文件信息、大标题）不进编辑器：看板自己有标题，也免得误删。 */
export function splitHead(text: string, mode: DocMode): [head: string, body: string] {
  if (mode === 'doc') return ['', text];
  const head = /^(?:---\n[\s\S]*?\n---(?:\n|$))?(?:[ \t]*\n)*(?:# .*(?:\n|$))?(?:[ \t]*\n)*/.exec(text)?.[0] ?? '';
  return [head, text.slice(head.length)];
}

/** 垫着的反斜线只跟着「[状态]」开头的正文：这一下改得不像了就一起去掉，不露给主人。 */
export function unpad(tr: Transaction): ChangeSpec[] {
  return shapes(tr.startState.doc, 'memory').flatMap((s, i): ChangeSpec[] => {
    const at = s.padded ? tr.changes.mapPos(tr.startState.doc.line(i + 1).from + s.lead - 1, 1, MapMode.TrackAfter) : null;
    if (at === null) return [];
    const line = tr.newDoc.lineAt(at); const now = shapes(tr.newDoc, 'memory')[line.number - 1] as Shape;
    return now.padded && line.from + now.lead - 1 === at ? [] : [{ from: at, to: at + 1 }];
  });
}

/** 记忆写完收拾一遍：空条目、空标题、丢了正文的编号去掉；直接写的一行也算一条。元只认顶格的「- 」「- [状态] 」「## 」，别的写法换成这几种。原来就在文件里的行不动。 */
export function tidy(doc: Text, before: string): ChangeSpec[] {
  // 按行数，不按字：原来有一行的，只抵一行，新写了一样的照样收拾。
  const old = new Map<string, number>();
  for (const text of before.split('\n')) old.set(text, (old.get(text) ?? 0) + 1);
  return shapes(doc, 'memory').flatMap((s, i): ChangeSpec[] => {
    const line = doc.line(i + 1);
    const left = old.get(line.text) ?? 0;
    if (left > 0) { old.set(line.text, left - 1); return []; }
    const orphan = s.kind === 'p' && /^\s*<!--\s*m:/.test(line.text);
    if (orphan || ((s.kind === 'li' || s.kind === 'h') && body(line, s).trim() === '') || /^\s*(?:[-*+]|#{1,6})\s*$/.test(line.text)) return [{ from: line.from, to: Math.min(line.to + 1, doc.length) }];
    if (s.kind === 'rule' || s.kind === 'blank') return [];
    const text = s.kind === 'p' || s.kind === 'quote' ? `- ${line.text.slice(s.lead).trimStart()}` : line.text;
    const as = shapeOf(text, 'memory');
    const lead = as.kind === 'h' ? '## ' : as.status ? `- [${as.status}] ` : as.padded ? '- \\' : '- ';
    const had = line.text.length - (text.length - as.lead);
    return line.text.slice(0, had) === lead ? [] : [{ from: line.from, to: line.from + had, insert: lead }];
  });
}
