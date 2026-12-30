// 排好版的 Markdown，字就在上面改：标题是标题、条目是条目，记号不给看。单独成包，打开文档才取。
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { Annotation, EditorState, RangeSetBuilder, StateEffect, StateField, Transaction, type Range, type StateCommand } from '@codemirror/state';
import { Decoration, EditorView, WidgetType, drawSelection, keymap, type DecorationSet } from '@codemirror/view';
import { useEffect, useLayoutEffect, useRef } from 'react';
import type { ReactNode, RefObject } from 'react';
import { active, backspace, deleteForward, deleteToStart, emphasis, enter, heading, indent, lineMarks, list, settle, shapes, snug, splitHead, step, tidy, unpad, type Active, type DocMode, type Shape } from './doc-edit.ts';
import { REFOLD } from './hold-place.ts';
import { Icon } from './icon.tsx';

export type DocCommand = 'strong' | 'em' | 'h1' | 'h2' | 'h3' | 'ul' | 'ol';
export type DocHandle = { run: (command: DocCommand) => void; focus: () => void };
export type DocProps = {
  mode: DocMode; label: string; placeholder?: string;
  /** 外面换了内容（读到新的、用磁盘上的）rev 才加一；自己打的字不走这条路，免得慢一拍的旧值盖掉刚打的。 */
  value: string; rev: number;
  onChange: (text: string) => void; onBlur: () => void;
  /** 光标、选中的字变了，或者刚点进来：工具栏跟着亮。 */
  onActive: (active: Active) => void;
  handle: RefObject<DocHandle | null>;
  /** 记忆：这几条有出处可看，点开画什么。 */
  sources?: ReadonlySet<string>; renderSource?: (id: string) => ReactNode; slots?: Slots;
};

const commands = (mode: DocMode): Record<DocCommand, StateCommand> => ({
  strong: emphasis(mode, 'strong'), em: emphasis(mode, 'em'),
  h1: heading(mode, 1), h2: heading(mode, 2), h3: heading(mode, 3), ul: list(mode, false), ol: list(mode, true),
});

class Bullet extends WidgetType {
  readonly text: string;
  constructor(text: string) { super(); this.text = text; }
  override eq(other: Bullet) { return other.text === this.text; }
  toDOM() { const el = document.createElement('span'); el.className = 'doc-bullet'; el.textContent = this.text; return el; }
}
class Tag extends WidgetType {
  override eq() { return true; }
  toDOM() { const el = document.createElement('span'); el.className = 'doc-tag'; el.textContent = '提议'; return el; }
}
class Rule extends WidgetType {
  override eq() { return true; }
  toDOM() { const el = document.createElement('span'); el.className = 'doc-rule'; return el; }
}
/** 正文里嵌着的几块 React（出处的开关、点开的原话）：CodeMirror 只管摆空位，内容由外面用传送门画进去。
 *  这个分包一引 react-dom，打包器就把公用代码拆成一堆小包，首屏多好几个请求。 */
export type Slots = { put: (el: HTMLElement, node: ReactNode) => void; drop: (el: HTMLElement) => void };
abstract class Block extends WidgetType {
  readonly slots: Slots;
  constructor(slots: Slots) { super(); this.slots = slots; }
  protected abstract tag: string;
  protected abstract className: string;
  protected abstract draw(view: EditorView): ReactNode;
  toDOM(view: EditorView) {
    const el = document.createElement(this.tag); el.className = this.className; el.contentEditable = 'false';
    this.slots.put(el, this.draw(view));
    return el;
  }
  override destroy(el: HTMLElement) { this.slots.drop(el); }
  override ignoreEvent() { return true; }
}
class SourceToggle extends Block {
  protected tag = 'span'; protected className = 'doc-src-toggle';
  readonly id: string; readonly open: boolean;
  constructor(slots: Slots, id: string, open: boolean) { super(slots); this.id = id; this.open = open; }
  override eq(other: SourceToggle) { return other.id === this.id && other.open === this.open; }
  // 按下时不抢编辑器的焦点，免得失焦存一次。
  protected draw(view: EditorView) {
    return <button type="button" aria-label="原话" title="原话" aria-expanded={this.open} onMouseDown={e => e.preventDefault()}
      onClick={() => view.dispatch({ effects: toggleSource.of(this.id) })}><Icon name="quote" /></button>;
  }
}
class SourceCard extends Block {
  protected tag = 'div'; protected className = 'doc-src';
  readonly id: string; readonly render: (id: string) => ReactNode;
  constructor(slots: Slots, id: string, render: (id: string) => ReactNode) { super(slots); this.id = id; this.render = render; }
  override eq(other: SourceCard) { return other.id === this.id; }
  protected draw() { return this.render(this.id); }
}

const toggleSource = StateEffect.define<string>();
const setSources = StateEffect.define<ReadonlySet<string>>();
type Sources = { known: ReadonlySet<string>; open: ReadonlySet<string> };
const sourceField = StateField.define<Sources>({
  create: () => ({ known: new Set(), open: new Set() }),
  update(value, tr) {
    for (const e of tr.effects) {
      if (e.is(setSources)) value = { ...value, known: e.value };
      if (e.is(toggleSource)) { const open = new Set(value.open); if (!open.delete(e.value)) open.add(e.value); value = { ...value, open }; }
    }
    return value;
  },
});

const hide = Decoration.replace({});
const lineClass = (s: Shape) => s.kind === 'h' ? `doc-h doc-h${Math.min(s.level, 4)}` : `doc-${s.kind}`;

type Drawn = { all: DecorationSet; hidden: DecorationSet };
function draw(state: EditorState, mode: DocMode, slots: Slots | undefined, render: (id: string) => ReactNode): Drawn {
  const all: Range<Decoration>[] = [];
  const hidden: { from: number; to: number }[] = [];
  const conceal = (from: number, to: number, deco = hide) => { if (from < to) { all.push(deco.range(from, to)); hidden.push({ from, to }); } };
  const { known, open } = state.field(sourceField);
  const { main } = state.selection;
  shapes(state.doc, mode).forEach((s, i) => {
    const line = state.doc.line(i + 1);
    if (s.gone) { conceal(line.from, line.to, Decoration.replace({ block: true })); return; }
    all.push(Decoration.line({ class: lineClass(s), ...s.kind === 'li' && { attributes: { style: `--depth: ${s.depth}` } }, ...s.id && { attributes: { style: '--depth: 0', 'data-memory': s.id } } }).range(line.from));
    if (s.kind === 'rule') { if (main.head < line.from || main.head > line.to) all.push(Decoration.replace({ widget: new Rule() }).range(line.from, line.to)); return; }
    conceal(line.from, line.from + s.lead, s.kind === 'li' ? Decoration.replace({ widget: new Bullet(s.ordered ? s.marker : '•') }) : hide);
    for (const m of lineMarks(line, s)) {
      all.push(Decoration.mark({ class: `doc-${m.kind}` }).range(m.open.from, m.close.to));
      // 链接的地址看不见就改不了：光标进去才露出来。
      if (m.kind === 'link' && main.from <= m.close.to && main.to >= m.open.from) continue;
      conceal(m.open.from, m.open.to); conceal(m.close.from, m.close.to);
    }
    const tail = line.from + s.tail;
    conceal(tail, line.to);
    if (s.status === 'proposed') all.push(Decoration.widget({ widget: new Tag(), side: 1 }).range(line.to));
    if (slots && s.id && known.has(s.id)) {
      const isOpen = open.has(s.id);
      all.push(Decoration.widget({ widget: new SourceToggle(slots, s.id, isOpen), side: 2 }).range(line.to));
      if (isOpen) all.push(Decoration.widget({ widget: new SourceCard(slots, s.id, render), side: 3, block: true }).range(line.to));
    }
  });
  const atoms = new RangeSetBuilder<Decoration>();
  for (const h of hidden.sort((a, b) => a.from - b.from || a.to - b.to)) atoms.add(h.from, h.to, hide);
  return { all: Decoration.set(all, true), hidden: atoms.finish() };
}

function extensions(mode: DocMode, label: string, placeholder: string | undefined, slots: Slots | undefined, live: RefObject<DocProps>) {
  const drawn = StateField.define<Drawn>({
    create: state => draw(state, mode, slots, id => live.current.renderSource?.(id)),
    update: (value, tr) => tr.docChanged || tr.selection || tr.effects.length > 0 ? draw(tr.state, mode, slots, id => live.current.renderSource?.(id)) : value,
    provide: field => [EditorView.decorations.from(field, d => d.all), EditorView.atomicRanges.of(view => view.state.field(field).hidden)],
  });
  const run = commands(mode);
  return [
    sourceField, drawn, history(), drawSelection(), EditorView.lineWrapping,
    EditorView.contentAttributes.of({ 'aria-label': label, spellcheck: 'false', ...placeholder !== undefined && { 'data-placeholder': placeholder } }),
    EditorView.editorAttributes.of(view => ({ 'data-empty': view.state.doc.length === 0 ? '' : 'no' })),
    mode === 'memory' ? EditorState.transactionFilter.of(tr => {
      const changes = tr.docChanged && !tr.annotation(loaded) ? unpad(tr) : [];
      return changes.length > 0 ? [tr, { changes, sequential: true }] : tr;
    }) : [],
    // 光标不停在藏着的记号里。
    EditorState.transactionFilter.of(tr => {
      const { main } = tr.newSelection;
      if (!tr.selection && !tr.docChanged) return tr;
      if (!main.empty) {
        if (!tr.isUserEvent('select.pointer')) return tr;
        const { from, to } = snug(tr.newDoc, mode, main.from, main.to);
        return [tr, { selection: main.anchor <= main.head ? { anchor: from, head: to } : { anchor: to, head: from }, sequential: true }];
      }
      const at = settle(tr.newDoc, mode, main.head);
      return at === main.head ? tr : [tr, { selection: { anchor: at }, sequential: true }];
    }),
    keymap.of([
      { key: 'Enter', run: enter(mode) }, { key: 'Backspace', run: backspace(mode) }, { key: 'Delete', run: deleteForward(mode) },
      { key: 'Mod-Backspace', run: deleteToStart(mode) }, { key: 'ArrowLeft', run: step(mode, -1) }, { key: 'ArrowRight', run: step(mode, 1) },
      { key: 'Mod-b', run: run.strong }, { key: 'Mod-i', run: run.em },
      ...mode === 'doc' ? [{ key: 'Tab', run: indent(1), shift: indent(-1) }] : [],
      ...historyKeymap, ...defaultKeymap,
    ]),
  ];
}

/** 从磁盘换进来的，不是主人打的。 */
const loaded = Annotation.define<boolean>();

export function DocView(props: DocProps) {
  const { mode, label, rev, placeholder, sources, slots, handle } = props;
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const live = useRef(props);
  live.current = props;
  // 收拾条目时拿来比的底子：读进来或上次离手时的样子。
  const before = useRef('');

  useLayoutEffect(() => {
    const [, body] = splitHead(live.current.value, mode);
    before.current = body;
    const leave = (v: EditorView) => {
      const changes = mode === 'memory' ? tidy(v.state.doc, before.current) : [];
      if (changes.length > 0) v.dispatch({ changes });
      before.current = v.state.doc.toString();
      live.current.onBlur();
    };
    const v = new EditorView({
      parent: host.current as HTMLDivElement,
      state: EditorState.create({ doc: body, extensions: [
        extensions(mode, label, placeholder, slots, live),
        EditorView.updateListener.of(u => {
          if (u.docChanged && !u.transactions.some(tr => tr.annotation(loaded))) live.current.onChange(splitHead(live.current.value, mode)[0] + u.state.doc.toString());
          if (u.view.hasFocus && (u.docChanged || u.selectionSet || u.focusChanged)) live.current.onActive(active(u.state, mode));
        }),
        // 焦点还在这块里（点了原话那颗）就不算走。
        EditorView.domEventHandlers({ blur: (event, v) => { if (!(event.relatedTarget instanceof Node && v.dom.contains(event.relatedTarget))) leave(v); } }),
      ] }),
    });
    view.current = v;
    // 有焦点时 CodeMirror 改宽后会按估的行高补滚动，常补错，晚一拍才补就把刚摆好的那行又推走：改宽当场让它量完，读一次高度就会逼它量。
    const box = v.dom.closest('.thread-body') as HTMLElement;
    const measure = () => { v.requestMeasure(); v.lineBlockAtHeight(0); };
    box.addEventListener(REFOLD, measure);
    const run = commands(mode);
    handle.current = { focus: () => v.focus(), run: command => { v.focus(); run[command](v); } };
    return () => { if (v.hasFocus) leave(v); handle.current = null; view.current = null; box.removeEventListener(REFOLD, measure); v.destroy(); };
  }, [mode, label, placeholder, slots, handle]);

  useLayoutEffect(() => {
    const v = view.current as EditorView;
    const [, next] = splitHead(live.current.value, mode); const now = v.state.doc.toString();
    before.current = next;
    if (now === next) return;
    // 只换不一样的那一段，光标和滚动不跳。
    let from = 0; while (from < now.length && from < next.length && now[from] === next[from]) from++;
    let tail = 0; while (tail < now.length - from && tail < next.length - from && now[now.length - 1 - tail] === next[next.length - 1 - tail]) tail++;
    v.dispatch({ changes: { from, to: now.length - tail, insert: next.slice(from, next.length - tail) }, annotations: [loaded.of(true), Transaction.addToHistory.of(false)] });
  }, [rev, mode]);
  useEffect(() => { if (sources) view.current?.dispatch({ effects: setSources.of(sources) }); }, [sources]);
  return <div ref={host} className="doc" data-mode={mode} />;
}
