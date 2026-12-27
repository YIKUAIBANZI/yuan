// 设置各分区共用的几块：一组（小标题 + 一张卡）、点上去就能改的一行字、就地确认、关着的开关。
import { useRef, useState } from 'react';
import { Icon } from '../icon.tsx';
import type { ChangeEvent, KeyboardEvent, ReactNode } from 'react';

/** 一组设置：上面一行小标题，下面一张卡。没有标题就只有卡。setting：搜索能直接落到这一组。 */
export function Group({ title, label, action, children, className = '', setting }: { title?: string; label?: string; action?: ReactNode; children: ReactNode; className?: string; setting?: string }) {
  return <section className={`set-group ${className}`} aria-label={label ?? title} data-setting={setting}>
    {(title || action) && <div className="set-group-head">{title && <h3 className="set-group-title">{title}</h3>}{action}</div>}
    <div className="set-card">{children}</div>
  </section>;
}

/** 点上去就是在改，回车或移开保存，Esc 还原。清空交给调用方（删掉，或回到原样）。multiline：长句折行，回车照样是存。 */
export function InlineEdit({ value, label, className = '', placeholder, multiline, onSave }: { value: string; label: string; className?: string; placeholder?: string; multiline?: boolean; onSave: (text: string) => void }) {
  const [text, setText] = useState(value);
  const input = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  const commit = () => { const next = text.trim(); if (next !== value) onSave(next); if (!next) setText(value); };
  const props = {
    ref: input, className: `set-inline ${className}`, 'aria-label': label, placeholder, value: text, onBlur: commit,
    onChange: (e: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setText(e.target.value),
    onKeyDown: (e: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) { e.preventDefault(); input.current?.blur(); }
      // Esc 只还原这一格，不顺手关掉整张卡。
      if (e.key === 'Escape') { e.preventDefault(); setText(value); requestAnimationFrame(() => input.current?.blur()); }
    },
  };
  return multiline ? <textarea rows={1} {...props} /> : <input {...props} />;
}

/** 就地确认：一句问话，一个红字动作，一个取消。 */
export function Confirm({ ask, act, label, onYes, onNo }: { ask: string; act: string; label: string; onYes: () => void; onNo: () => void }) {
  return <span className="confirm-inline set-confirm" role="group" aria-label={label}>
    <span>{ask}</span>
    <button type="button" className="link-btn link-danger" onClick={onYes}>{act}</button>
    <button type="button" className="link-btn" onClick={onNo}>取消</button>
  </span>;
}

/** 开关：一行右边那颗。 */
export function Switch({ id, on, label, onToggle, disabled }: { id?: string; on: boolean; label?: string; onToggle: () => void; disabled?: boolean }) {
  return <button type="button" id={id} className="switch" role="switch" aria-checked={on} aria-label={label} disabled={disabled} onClick={onToggle} />;
}

/** 行下面那句 core 的原话。 */
export function Why({ text }: { text: string | null }) {
  return text ? <p className="set-why" role="alert">{text}</p> : null;
}

/** 一张卡最后那行「添加 ×××」：平时是一颗按钮，点了原地变成输入，回车或「添加」交出去，Esc 收起。没加上就把字留着，原因由调用方摆在卡下面。 */
export function AddRow({ label, hint, mono, onAdd }: { label: string; hint: string; mono?: boolean; onAdd: (text: string) => Promise<string | null> }) {
  const [open, setOpen] = useState(false); const [text, setText] = useState(''); const [busy, setBusy] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const shut = () => { setOpen(false); setText(''); requestAnimationFrame(() => button.current?.focus()); };
  const add = async () => {
    const value = text.trim();
    if (!value || busy) return;
    setBusy(true);
    const failed = await onAdd(value);
    setBusy(false);
    if (failed === null) shut();
  };
  if (!open) return <button ref={button} type="button" className="set-add" onClick={() => setOpen(true)}><span className="set-add-mark"><Icon name="plus" /></span>{label}</button>;
  return <form className="add-row" onSubmit={e => { e.preventDefault(); void add(); }} onBlur={e => { if (!text.trim() && !e.currentTarget.contains(e.relatedTarget)) { setOpen(false); } }}>
    <span className="set-add-mark"><Icon name="plus" /></span>
    <input className={mono ? 'add-row-input mono' : 'add-row-input'} autoFocus autoComplete="off" spellCheck={false} aria-label={label} placeholder={hint} value={text} onChange={e => setText(e.target.value)}
      onKeyDown={e => {
        if (e.key === 'Enter' && (e.nativeEvent.isComposing || e.keyCode === 229)) e.preventDefault();
        // Esc 只收这一行，不顺手关掉整张卡。
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); shut(); }
      }} />
    <button type="submit" className="btn btn-primary btn-pill add-row-go" disabled={busy || !text.trim()}>添加</button>
  </form>;
}
