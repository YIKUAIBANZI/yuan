// 随记、待办、提醒的编辑页：上面一张没有框的纸写内容，下面一张卡定日子和时间。时间打开就填好，写一句话就能存。
import { useState } from 'react';
import type { FormEvent, KeyboardEvent } from 'react';
import type { NotebookEntry as Entry } from '@yuan/shared';
import { imeKey } from './ime.ts';
import { saveKey } from './keys.ts';
import { Icon } from './icon.tsx';
import { addDays, dayPresets, dayText, nextHour, timePresets, untilText, wallNow } from './when.ts';
import { Calendar, FoldRow, Presets, TimeField } from './when-picker.tsx';

export type FormMode = 'todo' | 'idea' | 'remind' | 'reschedule' | 'pause';
const ASK: Record<'todo' | 'idea' | 'remind', { label: string; hint: string }> = {
  todo: { label: '待办内容', hint: '要完成什么？' }, idea: { label: '随记内容', hint: '写点什么' }, remind: { label: '提醒内容', hint: '要提醒什么？' },
};

/** core 里存着的那几项，也是改的时候带回去的原值：对不上就是别处先改了。 */
type Saved = { text: string; goal: string | null; topic: string | null; due_on: string | null; notify_at: string | null };
/** 表单上的四项。提醒写成墙上时间，没有是空的。 */
type Field = 'body' | 'topic' | 'due' | 'alarm';
type Shown = Record<Field, string>;
const FIELDS: Record<Field, string> = { body: '内容', topic: '主题', due: '截止日期', alarm: '提醒' };
const OWNS: Record<Field, readonly (keyof Saved)[]> = { body: ['goal', 'text'], topic: ['topic'], due: ['due_on'], alarm: ['notify_at'] };
const pick = (from: Saved, keys: readonly (keyof Saved)[]): Partial<Saved> => Object.fromEntries(keys.map(key => [key, from[key]]));

export function NotebookForm({ mode, row, today, timezone, pending, busy, error, save, onClose, onSettle }: {
  mode: FormMode; row: Entry | undefined; today: string; timezone: string;
  /** 这件事已经约着的提醒，早的在前。 */
  pending: string[];
  busy: boolean; error: string; save: (args: object) => void; onClose: () => void;
  /** 撞上别处改动之后主人选好了留哪份。 */
  onSettle: () => void;
}) {
  const now = wallNow(timezone);
  const timed = mode === 'remind' || mode === 'reschedule';
  const saved: Saved = { text: row?.text ?? '', goal: row?.goal ?? null, topic: row?.topic ?? null, due_on: row?.due_on ?? null, notify_at: pending[0] ?? null };
  const show = (from: Saved): Shown => ({
    body: ((mode === 'todo' ? from.goal : null) ?? from.text).trim(), topic: from.topic ?? '', due: from.due_on ?? '', alarm: from.notify_at ? wallNow(timezone, from.notify_at) : '',
  });
  // 打开这一页时看到的；别处改过、主人选了留哪份之后换成新的现值。
  const [base, setBase] = useState(saved);
  const [kind] = useState(row?.kind);
  const opened = show(base);
  const latest = show(saved);
  const [text, setText] = useState(opened.body);
  const [topic, setTopic] = useState(opened.topic);
  const [due, setDue] = useState(mode === 'pause' ? addDays(today, 1) : mode === 'todo' ? opened.due : '');
  // 空的就是没改提醒：展开看看、收起来都不算改。
  const [alarm, setAlarm] = useState(timed ? opened.alarm || nextHour(now) : '');
  const [open, setOpen] = useState<'day' | 'due' | 'alarm' | 'topic' | null>(null);
  const fold = (key: NonNullable<typeof open>) => ({ open: open === key, onOpen: (on: boolean) => setOpen(on ? key : null) });

  const mine: Shown = { body: text.trim(), topic: topic.trim(), due, alarm: alarm || opened.alarm };
  const converting = row !== undefined && kind !== mode;
  const own: Field[] = mode === 'todo' ? ['body', 'topic', 'due', 'alarm'] : mode === 'idea' ? ['body', 'topic'] : [];
  // 真改过的才写：两页改的不是同一项就互不影响。转类时内容总要带上。
  const edited = own.filter(field => mine[field] !== opened[field] && mine[field] !== latest[field] || field === 'body' && converting);
  // 自己这次存的先从推送里回来也会对不上，存着的时候不算。
  const clashes = row && !busy ? edited.filter(field => latest[field] !== opened[field] && latest[field] !== mine[field]) : [];
  const moved = alarm !== '' && alarm !== opened.alarm;
  const past = (timed || moved) && alarm <= now;
  const lastAlarm = (alarm || (pending.length ? wallNow(timezone, pending.at(-1)) : '')).slice(0, 10);
  const late = mode === 'todo' && due !== '' && lastAlarm > due;
  const writes = mode === 'todo' || mode === 'idea' || mode === 'remind';
  const ready = !busy && !past && clashes.length === 0 && (!writes || text.trim() !== '');
  const submit = (event?: FormEvent) => {
    event?.preventDefault();
    if (!ready) return;
    const at = alarm.replace('T', ' ');
    if (mode === 'pause') save({ op: 'update', id: row?.id, review_on: due });
    else if (mode === 'reschedule') { if (moved) save({ op: 'reschedule', notify_at: at }); else onClose(); }
    else if (mode === 'remind') save({ op: 'remind', text: mine.body, notify_at: at });
    else if (!row) save({ op: 'add', text: mine.body, kind: mode, ...(mine.topic && { topic: mine.topic }), ...(mode === 'todo' && due && { due_on: due }), ...(moved && { notify_at: at }) });
    else if (edited.length === 0) onClose();
    else {
      const values = { body: mode === 'todo' ? { goal: mine.body } : { text: mine.body }, topic: { topic: mine.topic }, due: { due_on: due }, alarm: { notify_at: at } };
      save({ op: 'update', id: row.id, kind: mode, ...Object.assign({}, ...edited.map(field => values[field])) as object,
        was: Object.assign({}, ...edited.map(field => pick(latest[field] === mine[field] ? saved : base, OWNS[field]))) as Partial<Saved> });
    }
  };
  /** 别处先改了：用已保存的就把那几项换过来；保留我的就只换底，框里的不动。 */
  const settle = (theirs: boolean) => {
    if (theirs) for (const field of clashes) {
      if (field === 'body') setText(latest.body);
      if (field === 'topic') setTopic(latest.topic);
      if (field === 'due') setDue(latest.due);
      if (field === 'alarm') setAlarm('');
    }
    setBase(old => ({ ...old, ...pick(saved, clashes.flatMap(field => OWNS[field])) }));
    onSettle();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Enter' || event.shiftKey || imeKey(event)) return;
    // 随记常写好几行，回车留给换行，带着 ⌘（Windows 是 Ctrl）才存。
    if (mode === 'idea' && !saveKey(event)) return;
    event.preventDefault(); submit();
  };
  const alarmText = (at: string) => `${dayText(at.slice(0, 10), today)} ${at.slice(11)}`;
  const shown: Shown = { ...latest, due: latest.due && dayText(latest.due, today), alarm: latest.alarm && alarmText(latest.alarm) };
  // 日历和时分从哪儿起：改到的 > 原来约的 > 一个还没设的起点。
  const day = mine.alarm.slice(0, 10);
  const from = mine.alarm || nextHour(now);
  const setDay = (date: string) => setAlarm(`${date}T${from.slice(11)}`);
  const until = alarm ? untilText(alarm, now) : null;
  const time = <div className="when-time"><Icon name="clock" /><span className="fold-row-label">时间</span><TimeField label="提醒时间" value={from} unset={mine.alarm === ''} onChange={setAlarm} /></div>;

  return <form className="nb-form" onSubmit={submit}>
    {writes && <textarea className="nb-text" aria-label={ASK[mode].label} placeholder={ASK[mode].hint} autoFocus rows={2} value={text} onChange={e => setText(e.target.value)} onKeyDown={onKeyDown} />}
    {clashes.length > 0 && <section className="nb-clash" aria-label="已在别处更新">
      <p className="nb-clash-title" role="status">已在别处更新</p>
      <dl>{clashes.map(field => <div key={field} className="nb-clash-row"><dt>已保存的{FIELDS[field]}</dt><dd data-empty={shown[field] === '' || undefined}>{shown[field] || '未设置'}</dd></div>)}</dl>
      <div className="nb-clash-acts">
        <button type="button" className="btn btn-pill" onClick={() => settle(true)}>使用已保存的</button>
        <button type="button" className="btn btn-pill" onClick={() => settle(false)}>保留我的</button>
      </div>
    </section>}
    {timed && <>
      <Presets label="常用时间" options={timePresets(now)} value={alarm} onPick={setAlarm} />
      <div className="set-card">
        <FoldRow icon="calendar" label="日期" value={dayText(alarm.slice(0, 10), today)} {...fold('day')}><Calendar value={alarm.slice(0, 10)} min={today} today={today} onPick={setDay} /></FoldRow>
        {time}
      </div>
    </>}
    {mode === 'pause' && <>
      <Presets label="常用日期" options={dayPresets(today).slice(1)} value={due} onPick={setDue} />
      <div className="set-card">
        <Calendar value={due} min={today} today={today} onPick={setDue} />
      </div>
      <button type="button" className="btn btn-soft" disabled={busy} onClick={() => save({ op: 'update', id: row?.id, paused: true })}>不设日期，由我主动恢复</button>
    </>}
    {(mode === 'todo' || mode === 'idea') && <div className="set-card">
      {mode === 'todo' && <>
        <FoldRow icon="calendar" label="截止日期" value={due ? dayText(due, today) : null} onClear={() => { setDue(''); setOpen(null); }} {...fold('due')}>
          <Presets label="常用日期" options={dayPresets(today)} value={due} onPick={setDue} /><Calendar value={due} today={today} onPick={setDue} />
        </FoldRow>
        <FoldRow icon="bell" label={opened.alarm ? '更改提醒' : '提醒'} value={moved ? alarmText(alarm) : null} empty={opened.alarm ? alarmText(opened.alarm) : '未设置'}
          onClear={() => { setAlarm(''); setOpen(null); }} {...fold('alarm')}>
          <Presets label="常用时间" options={timePresets(now)} value={mine.alarm} onPick={setAlarm} /><Calendar value={day} min={today} today={today} onPick={setDay} />{time}
        </FoldRow>
      </>}
      <label className="nb-topic"><Icon name="tag" /><span className="fold-row-label">主题</span><input className="nb-topic-input" placeholder="未设置" value={topic} onChange={e => setTopic(e.target.value)} /></label>
    </div>}
    {past ? <p className="nb-note" data-tone="warn" role="status">这个时间已经过去，请选择之后的时间</p>
      : late ? <p className="nb-note" data-tone="warn" role="status">提醒时间晚于截止日期</p>
      : timed && until && <p className="nb-note" role="status">将在 {until}提醒</p>}
    {error && clashes.length === 0 && <p className="nb-note" data-tone="bad" role="alert">{error}</p>}
    <div className="nb-foot">
      <button type="submit" className="btn btn-primary btn-pill" disabled={!ready}>{row || mode === 'reschedule' || mode === 'pause' ? '保存' : mode === 'remind' ? '创建提醒' : mode === 'todo' ? '创建待办' : '保存随记'}</button>
      <button type="button" className="btn btn-soft btn-pill" onClick={onClose}>取消</button>
    </div>
  </form>;
}
