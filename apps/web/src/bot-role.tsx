// bot 的岗位说明页：一张没有框的纸。岗位说明是正文，下面接岗位经验和一条一条的交付前检查。
import { useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import type { BotView } from '@yuan/shared';
import { imeKey } from './ime.ts';
import { SubPage } from './agent-pane.tsx';
import { SaveState, useAutosave, type SaveStatus } from './autosave.tsx';
import type { Bots } from './bots.ts';
import { Icon, type IconName } from './icon.tsx';
import { TooLong, overLength } from './too-long.tsx';

const MAX = 2000;
const ROLE_MAX = 4000;
const WORST: SaveStatus[] = ['failed', 'saving', 'saved'];

/** 停手就存、移开就存、切走也补存。三段各存各的，页头只写一个状态。 */
export function BotRole({ bot, bots, onBack }: { bot: BotView; bots: Bots; onBack: () => void }) {
  const [error, setError] = useState('');
  const patch = (body: Parameters<Bots['patch']>[1]) => {
    setError('');
    return bots.patch(bot.id, body).then(() => 'ok' as const, (e: unknown) => { setError(e instanceof Error ? e.message : String(e)); return 'failed' as const; });
  };
  const [role, setRole] = useState(bot.role);
  const [notes, setNotes] = useState(bot.notes ?? '');
  const [checks, setChecks] = useState(bot.checks ?? '');
  // 岗位说明清空了不存，移开时换回原来那段。超了上限的也不存，字留在框里，底下写着超了多少。
  const saveRole = useAutosave(async next => next.trim() === '' || overLength(next.trim(), ROLE_MAX) > 0 ? 'conflict' : patch({ role: next.trim() }));
  const saveNotes = useAutosave(async next => overLength(next, MAX) > 0 ? 'conflict' : patch({ notes: next }));
  const saveChecks = useAutosave(async next => overLength(next, MAX) > 0 ? 'conflict' : patch({ checks: next }));
  const saves = [saveRole, saveNotes, saveChecks];
  const status = WORST.find(s => saves.some(x => x.status === s)) ?? 'idle';
  const retry = () => {
    if (saveRole.status === 'failed') saveRole.retry(role);
    if (saveNotes.status === 'failed') saveNotes.retry(notes);
    if (saveChecks.status === 'failed') saveChecks.retry(checks);
  };
  return <SubPage title="岗位说明" onBack={onBack} tail={<SaveState status={status} onRetry={retry} />}>
    <div className="paper">
      <textarea className="paper-text paper-lead" aria-label="岗位说明" placeholder="负责什么、交出什么、怎样算好" value={role}
        onChange={e => { setRole(e.target.value); saveRole.change(e.target.value); }}
        onBlur={() => { if (role.trim() === '') setRole(bot.role); saveRole.flush(); }} />
      <TooLong over={overLength(role.trim(), ROLE_MAX)} max={ROLE_MAX} />
      <section className="paper-part">
        <PartTitle icon="bulb" tone={4} label="岗位经验" />
        <textarea className="paper-text" aria-label="岗位经验" placeholder="这类活里攒下的做法" value={notes}
          onChange={e => { setNotes(e.target.value); saveNotes.change(e.target.value); }} onBlur={saveNotes.flush} />
        <TooLong over={overLength(notes, MAX)} max={MAX} />
      </section>
      <section className="paper-part">
        <PartTitle icon="tasks" tone={5} label="交付前检查" />
        <Checklist label="交付前检查" value={checks} onChange={next => { setChecks(next); saveChecks.change(next); }} onBlur={saveChecks.flush} />
        <TooLong over={overLength(checks, MAX)} max={MAX} />
      </section>
      {error && <p className="form-error" role="alert">{error}</p>}
    </div>
  </SubPage>;
}

function PartTitle({ icon, tone, label }: { icon: IconName; tone: number; label: string }) {
  return <h3 className="paper-title"><span className="profile-mark" data-tone={tone}><Icon name={icon} /></span>{label}</h3>;
}

/** 存着的一段话拆成一条一条：一行一条，去掉行首的「-」「1.」和空行。 */
export const checkLines = (text: string): string[] =>
  text.split('\n').map(line => line.replace(/^\s*(?:[-*•]\s+|\d+[.、)]\s*)/, '').trim()).filter(Boolean);

/** 一行一条的清单：回车加一条，行首退格并到上一条，贴进来几行就是几条；最后总留一行空的等着写。 */
function Checklist({ label, value, onChange, onBlur }: { label: string; value: string; onChange: (text: string) => void; onBlur: () => void }) {
  const [lines, setLines] = useState(() => checkLines(value));
  const list = useRef<HTMLUListElement>(null);
  // 行增减之后光标该去哪：等新的行画出来再落。
  const next = useRef<{ row: number; at: number } | null>(null);
  const boxes = () => [...list.current?.querySelectorAll('textarea') ?? []];
  const go = (row: number, at: number) => { const box = boxes()[row]; box?.focus(); box?.setSelectionRange(at, at); };
  useLayoutEffect(() => { if (next.current) { go(next.current.row, next.current.at); next.current = null; } }, [lines]);

  const rows = lines.at(-1) === '' ? lines : [...lines, ''];
  const put = (all: string[]) => { setLines(all); onChange(all.map(l => l.trim()).filter(Boolean).join('\n')); };
  const edit = (i: number, text: string, caret: number) => {
    const before = text.slice(0, caret).split('\n');
    if (text.includes('\n')) next.current = { row: i + before.length - 1, at: before.at(-1)?.length ?? 0 };
    put(rows.toSpliced(i, 1, ...text.split('\n')));
  };
  const keys = (e: KeyboardEvent<HTMLTextAreaElement>, i: number) => {
    if (imeKey(e)) return;
    const { selectionStart: from, selectionEnd: to } = e.currentTarget;
    const text = rows[i] ?? ''; const above = rows[i - 1];
    if (e.key === 'Enter' && text === '') e.preventDefault();
    if (e.key === 'Backspace' && to === 0 && above !== undefined) {
      e.preventDefault();
      next.current = { row: i - 1, at: above.length };
      put(rows.toSpliced(i - 1, 2, above + text));
    }
    if (e.key === 'ArrowUp' && to === 0 && above !== undefined) { e.preventDefault(); go(i - 1, above.length); }
    if (e.key === 'ArrowDown' && from === text.length && i < rows.length - 1) { e.preventDefault(); go(i + 1, 0); }
  };
  return <ul ref={list} className="checks" aria-label={label} onBlur={e => {
    if (e.currentTarget.contains(e.relatedTarget)) return;
    setLines(l => l.filter(line => line.trim() !== ''));
    onBlur();
  }}>
    {rows.map((line, i) => { const add = i === rows.length - 1 && line === ''; return <li key={i} className="check-line" data-add={add || undefined}>
      <Icon name={add ? 'plus' : 'check'} />
      <textarea className="paper-text" rows={1} aria-label={add ? '添加检查' : `第 ${i + 1} 条检查`} placeholder={add ? '加一条' : undefined} value={line}
        onChange={e => edit(i, e.target.value, e.target.selectionStart)} onKeyDown={e => keys(e, i)} />
    </li>; })}
  </ul>;
}
