// 随记、待办、提醒的编辑页：上面一张没有框的纸写内容，下面一张卡定日子和时间。时间打开就填好，写一句话就能存。
import { useState } from 'react';
import type { FormEvent, KeyboardEvent } from 'react';
import type { NotebookEntry as Entry } from '@yuan/shared';
import { Icon } from './icon.tsx';
import { addDays, dayPresets, dayText, nextHour, timePresets, untilText, wallNow } from './when.ts';
import { Calendar, FoldRow, Presets, TimeField } from './when-picker.tsx';

export type FormMode = 'todo' | 'idea' | 'remind' | 'reschedule' | 'pause';
const ASK: Record<'todo' | 'idea' | 'remind', { label: string; hint: string }> = {
  todo: { label: '待办内容', hint: '要完成什么？' }, idea: { label: '随记内容', hint: '写点什么' }, remind: { label: '提醒内容', hint: '要提醒什么？' },
};

export function NotebookForm({ mode, row, today, timezone, pending, busy, save, onClose }: {
  mode: FormMode; row: Entry | undefined; today: string; timezone: string;
  /** 这件事已经约着的提醒（墙上时间）。 */
  pending: string[];
  busy: boolean; save: (args: object) => void; onClose: () => void;
}) {
  const now = wallNow(timezone);
  const timed = mode === 'remind' || mode === 'reschedule';
  const [text, setText] = useState((mode === 'todo' ? row?.goal ?? row?.text : row?.text) ?? '');
  const [topic, setTopic] = useState(row?.topic ?? '');
  const [due, setDue] = useState(mode === 'pause' ? addDays(today, 1) : mode === 'todo' ? row?.due_on ?? '' : '');
  const [alarm, setAlarm] = useState(timed ? nextHour(now) : '');
  const [open, setOpen] = useState<'day' | 'due' | 'alarm' | 'topic' | null>(null);
  const fold = (key: NonNullable<typeof open>) => ({ open: open === key, onOpen: (on: boolean) => setOpen(on ? key : null) });

  const past = alarm !== '' && alarm <= now;
  const lastAlarm = (alarm || [...pending].sort().at(-1) || '').slice(0, 10);
  const late = mode === 'todo' && due !== '' && lastAlarm > due;
  const writes = mode === 'todo' || mode === 'idea' || mode === 'remind';
  const ready = !busy && !past && (!writes || text.trim() !== '');
  const submit = (event?: FormEvent) => {
    event?.preventDefault();
    if (!ready) return;
    const notify = alarm && { notify_at: alarm.replace('T', ' ') };
    const body = text.trim();
    if (mode === 'pause') save({ op: 'update', id: row?.id, review_on: due });
    else if (mode === 'reschedule') save({ op: 'reschedule', ...notify });
    else if (mode === 'remind') save({ op: 'remind', text: body, ...notify });
    else save({ ...(row ? { op: 'update', id: row.id, ...(mode === 'todo' ? { goal: body } : { text: body }) } : { op: 'add', text: body }), kind: mode,
      ...((topic.trim() || row) && { topic: topic.trim() }), ...(mode === 'todo' && (due || row) && { due_on: due }), ...notify });
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
    // 随记常写好几行，回车留给换行，⌘↩ 才存。
    if (mode === 'idea' && !event.metaKey) return;
    event.preventDefault(); submit();
  };
  const setDay = (date: string) => setAlarm(`${date}T${(alarm || nextHour(now)).slice(11)}`);
  const setTime = (time: string) => setAlarm(`${(alarm || nextHour(now)).slice(0, 10)}T${time}`);
  const until = alarm ? untilText(alarm, now) : null;
  const time = <div className="when-time"><Icon name="clock" /><span className="fold-row-label">时间</span><TimeField label="提醒时间" value={(alarm || nextHour(now)).slice(11)} onChange={setTime} /></div>;

  return <form className="nb-form" onSubmit={submit}>
    {writes && <textarea className="nb-text" aria-label={ASK[mode].label} placeholder={ASK[mode].hint} autoFocus rows={2} value={text} onChange={e => setText(e.target.value)} onKeyDown={onKeyDown} />}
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
        <FoldRow icon="bell" label={pending.length ? '更改提醒' : '提醒'} value={alarm ? `${dayText(alarm.slice(0, 10), today)} ${alarm.slice(11)}` : null} empty={pending[0] ? `${dayText(pending[0].slice(0, 10), today)} ${pending[0].slice(11)}` : '未设置'}
          onClear={() => { setAlarm(''); setOpen(null); }} open={open === 'alarm'} onOpen={on => { setOpen(on ? 'alarm' : null); if (on && !alarm) setAlarm(nextHour(now)); }}>
          <Presets label="常用时间" options={timePresets(now)} value={alarm} onPick={setAlarm} /><Calendar value={alarm.slice(0, 10)} min={today} today={today} onPick={setDay} />{time}
        </FoldRow>
      </>}
      <label className="nb-topic"><Icon name="tag" /><span className="fold-row-label">主题</span><input className="nb-topic-input" placeholder="未设置" value={topic} onChange={e => setTopic(e.target.value)} /></label>
    </div>}
    {past ? <p className="nb-note" data-tone="warn" role="status">这个时间已经过去，请选择之后的时间</p>
      : late ? <p className="nb-note" data-tone="warn" role="status">提醒时间晚于截止日期</p>
      : timed && until && <p className="nb-note" role="status">将在 {until}提醒</p>}
    <div className="nb-foot">
      <button type="submit" className="btn btn-primary btn-pill" disabled={!ready}>{row || mode === 'reschedule' || mode === 'pause' ? '保存' : mode === 'remind' ? '创建提醒' : mode === 'todo' ? '创建待办' : '保存随记'}</button>
      <button type="button" className="btn btn-soft btn-pill" onClick={onClose}>取消</button>
    </div>
  </form>;
}
