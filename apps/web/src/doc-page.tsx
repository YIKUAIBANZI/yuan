// 文档页的外壳：返回、标题、格式工具栏、保存状态、放大。人设、规矩、记忆、读来的都用它。
import { useCallback, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';
import type { Active, DocMode } from './doc-edit.ts';
import type { DocCommand, DocHandle } from './doc-view.tsx';
import { Icon } from './icon.tsx';
import { KEYS } from './keys.ts';
import { ThreadBody } from './thread-body.tsx';
import { useZoom } from './use-zoom.ts';

const NONE: Active = { strong: false, em: false, level: 0, ul: false, ol: false };
type Tool = { run: DocCommand; label: string; face: ReactNode; on: (a: Active) => boolean };
const level = (n: 1 | 2 | 3, label: string): Tool => ({ run: `h${n}`, label, face: `H${n}`, on: a => a.level === n });
const MARKS: Tool[] = [
  { run: 'strong', label: `加粗（${KEYS.bold}）`, face: <b>B</b>, on: a => a.strong },
  { run: 'em', label: `斜体（${KEYS.italic}）`, face: <i>I</i>, on: a => a.em },
];
const BULLETS: Tool = { run: 'ul', label: '条目', face: <Icon name="bullets" />, on: a => a.ul };
// 记忆里只有分组标题和条目，别的标题和编号元不认，不摆。
const TOOLS: Record<DocMode, Tool[][]> = {
  doc: [MARKS, [level(1, '一级标题'), level(2, '二级标题'), level(3, '三级标题')], [BULLETS, { run: 'ol', label: '编号', face: <Icon name="numbers" />, on: a => a.ol }]],
  memory: [MARKS, [level(2, '分组标题'), BULLETS]],
};

/** 一页里可能有几份文档，工具栏管最后点进去的那份，一上来是第一份。 */
export type DocTools = { active: Active; use: (handle: RefObject<DocHandle | null>, active: Active) => void; run: (command: DocCommand) => void; focus: () => void };
export function useDocTools(first: RefObject<DocHandle | null>): DocTools {
  const at = useRef(first);
  const [active, setActive] = useState(NONE);
  return {
    active,
    use: useCallback((handle, next) => { at.current = handle; setActive(next); }, []),
    run: useCallback(command => at.current.current?.run(command), []),
    focus: useCallback(() => at.current.current?.focus(), []),
  };
}

function Toolbar({ mode, tools }: { mode: DocMode; tools: DocTools }) {
  return <div className="doc-tools" role="toolbar" aria-label="格式">
    {TOOLS[mode].map((group, n) => <div key={n} className="doc-tools-group">{group.map(t =>
      <button key={t.run} type="button" className="doc-tool" aria-label={t.label} title={t.label} aria-pressed={t.on(tools.active)}
        onMouseDown={e => e.preventDefault()} onClick={() => tools.run(t.run)}>{t.face}</button>)}</div>)}
  </div>;
}

export function DocPage({ title, className = '', attrs, backLabel, onBack, mode, tools, tail, children }: {
  title: string; className?: string; attrs?: Record<string, string>; backLabel: string; onBack: () => void;
  /** 给了才有工具栏。 */
  mode?: DocMode; tools?: DocTools; tail?: ReactNode; children: ReactNode;
}) {
  const page = useRef<HTMLElement>(null);
  const [big, setBig] = useZoom(page, tools?.focus);
  return <section ref={page} className={`thread doc-page ${className}`} aria-label={title} data-zoom={big || undefined} {...attrs}>
    <header className="thread-head" data-drag={big ? '' : undefined}>
      <button type="button" className="icon-btn" aria-label={backLabel} title={backLabel} onClick={onBack}><Icon name="back" /></button>
      <div className="thread-heading"><h2 className="thread-title"><span className="thread-title-text">{title}</span></h2></div>
      {mode && tools && <Toolbar mode={mode} tools={tools} />}
      {tail}
      <button type="button" className="icon-btn" aria-label={big ? '缩小' : '放大'} title={big ? '缩小' : '放大'} onClick={() => setBig(b => !b)}><Icon name={big ? 'shrink' : 'expand'} /></button>
    </header>
    <ThreadBody>{children}</ThreadBody>
  </section>;
}
