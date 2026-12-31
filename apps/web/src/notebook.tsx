import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import type { Notebook, NotebookEntry as Entry, NotificationView, SchedulesResponse } from '@yuan/shared';
import { fileUrl } from './file-url.ts';
import { NotebookForm, type FormMode } from './notebook-form.tsx';
import { dayShort, wallNow } from './when.ts';
import { Icon } from './icon.tsx';
import { StatusMark } from './status-mark.tsx';
import { PendingDrop } from './task-panel.tsx';
import { command, HttpError, type BoardRead } from './task-thread.tsx';
import { ThreadBody } from './thread-body.tsx';
import './styles/notebook.css';

type Book = {
  data: Notebook | null; error: string; busy: boolean; open: (id: string) => void;
  save: (args: object, success?: (id: string) => void) => void;
  /** 收掉那行错话。 */
  calm: () => void;
  /** 办完一件。 */
  finish: (r: Entry) => void;
  /** 刚办完、还能撤销的几件。 */
  done: Done[]; undo: (id: string) => Promise<void>; drop: (id: string) => void;
};
type Done = { id: string; name: string };
const Context = createContext<Book | null>(null);
const live = (r: Entry) => r.status === 'live' && !r.archived_at;
const label = (r: Entry) => r.archived_at ? '已归档' : r.status === 'done' ? '已完成' : r.status === 'dropped' ? '已放弃' :
  r.status === 'expired' ? '已过期' : r.kind === 'legacy' ? '旧记录' : r.kind === 'idea' ? '随记' : r.kind === 'todo' ? '待办' : '近况';
const title = (r: Entry) => r.kind === 'todo' ? r.goal ?? r.text : r.text;
const time = (iso: string, timeZone: string) => new Intl.DateTimeFormat('sv-SE',{timeZone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'}).format(new Date(iso));

const UNDO_MS = 8000;
/** 刚办完的几件：各自留 8 秒撤销，撤哪件回哪件。放在最外层，换一页还在。 */
function useFinished(run: (args: object) => Promise<string>) {
  const [done,setDone] = useState<Done[]>([]);
  const timers = useRef(new Map<string,number>());
  const going = useRef(new Set<string>());
  const drop = (id: string) => { window.clearTimeout(timers.current.get(id)); timers.current.delete(id); setDone(list=>list.filter(d=>d.id!==id)); };
  const hold = (id: string) => { timers.current.set(id,window.setTimeout(()=>drop(id),UNDO_MS)); };
  useEffect(()=>()=>timers.current.forEach(timer=>window.clearTimeout(timer)),[]);
  /** 同一件在路上时再点不算。 */
  const once = async (id: string, act: () => Promise<void>) => {
    if (going.current.has(id)) return;
    going.current.add(id);
    try { await act(); } finally { going.current.delete(id); }
  };
  return { done, drop,
    finish: (r: Entry) => once(r.id,async () => {
      if (timers.current.has(r.id)) return;
      await run({op:'close',id:r.id,how:'done'});
      setDone(list=>[...list,{id:r.id,name:title(r)}]); hold(r.id);
    }),
    /** 没撤成就抛出去、再留 8 秒：那一行写着为什么，还能再点。 */
    undo: (id: string) => once(id,async () => {
      window.clearTimeout(timers.current.get(id));
      try { await run({op:'restore',id,undo:true}); } catch(e) { hold(id); throw e; }
      drop(id);
    }),
  };
}
function UndoList({done}: {done:Done[]}) {
  const {undo} = useContext(Context) as Book;
  return done.map(d=><PendingDrop key={d.id} op={d.id} label={`已完成「${d.name}」`} undo={undo}/>);
}

export function NotebookProvider({children,read,turns,open,refresh,schedules}: {
  children: ReactNode; read: BoardRead; turns: number; open: Book['open']; schedules: unknown;
  refresh: (rows: SchedulesResponse['schedules']) => void;
}) {
  const [data,setData] = useState<Notebook|null>(null);
  const [error,setError] = useState('');
  const [busy,setBusy] = useState(false);
  const [version,change] = useState(0);
  useEffect(() => {
    let current = true;
    const load = async () => {
      const response = await read('/api/notebook');
      if (!response.ok) throw Error('随记读取失败');
      const next = await response.json() as Notebook;
      if (current) {setData(next);setError(old=>old==='随记读取失败'?'':old);}
    };
    const update = () => void load().catch((e: Error) => { if (current) setError(e.message); });
    update();
    const timer = window.setInterval(update,60000);
    window.addEventListener('focus', update);
    return () => { current=false; window.clearInterval(timer); window.removeEventListener('focus',update); };
  },[read,turns,version,schedules]);
  /** 写一下，成了就重读随记和日程。没成就抛给叫它的人。 */
  const run = async (args: object) => {
    const out = await command(read,'/api/notebook',args) as {id:string};
    change(v=>v+1);
    void (async () => {
      const response = await read('/api/schedules');
      if (response.ok) refresh((await response.json() as SchedulesResponse).schedules);
    })().catch((e: Error)=>setError(e.message));
    return out.id;
  };
  const failed = (e: unknown) => {
    setError((e as Error).message);
    // 409 是眼前这份已经落后：重读，让表单看得到别处改成了什么。
    if (e instanceof HttpError && e.status === 409) change(v=>v+1);
  };
  const save = async (args: object, success?: (id: string) => void) => {
    if (busy) return;
    setBusy(true); setError('');
    try { const id = await run(args); success?.(id); } catch(e) { failed(e); } finally { setBusy(false); }
  };
  const finished = useFinished(run);
  const finish = (r: Entry) => { setError(''); void finished.finish(r).catch(failed); };
  return <Context.Provider value={{data,error,busy,open,save,calm:()=>setError(''),...finished,finish}}>{children}</Context.Provider>;
}

export function Receipt({event}: {event:string}) {
  const book = useContext(Context);
  return <>{book?.data?.notifications.filter(n=>!n.recent_id && n.source_id===event && n.state!=='已取消').map(n=>
    <button key={n.id} className="pill nb-receipt" onClick={()=>book.open(n.id)}>提醒 · {n.name}</button>)}
    {book?.data?.entries.filter(r=>r.kind !== 'context' && r.src_event_ids.includes(event)).map(r=>
    <button key={r.id} className="pill nb-receipt" onClick={()=>book.open(r.id)}>{label(r)} · {title(r)}</button>)}</>;
}

/** 没办的待办，先到期的在前。 */
export function useTodos(): Entry[] {
  const rows = useContext(Context)?.data?.entries.filter(r=>r.kind==='todo' && live(r)) ?? [];
  return rows.sort((a,b)=>(a.due_on ?? 'z').localeCompare(b.due_on ?? 'z'));
}

/** 组标题就是去随记与待办那一页的入口。 */
/** 记忆页最上面的入口行。 */
export function NotebookRow() {
  const book = useContext(Context);
  const count = useTodos().length;
  if (!book) return null;
  return <li><button type="button" className="ws-row" data-row-note="home" onClick={()=>book.open('home')}>
    <Icon name="pencil"/><span className="ws-row-title">随记与待办</span>{count > 0 && <span className="ws-row-meta">{count}</span>}<span className="mem-go" aria-hidden="true"><Icon name="chevron"/></span></button></li>;
}
export function NotebookLink() {
  const book = useContext(Context);
  const count = useTodos().length;
  if (!book) return null;
  return <h3 className="ws-group-title"><button type="button" className="task-fold" data-row-note="home" onClick={()=>book.open('home')}>
    随记与待办{count > 0 && <span className="ws-count">{count}</span>}<span className="nb-all">全部</span></button></h3>;
}

const TOP = 3;
/** 今天页里的一组：最先到期的几件，行首的框点了就是办完，原位留 8 秒撤销。 */
export function TodoGroup() {
  const book = useContext(Context);
  const todos = useTodos();
  if (!book?.data) return null;
  const {today} = book.data;
  const due = (r: Entry) => !r.due_on ? null : r.due_on < today ? '逾期' : r.due_on === today ? '今天' : r.due_on.slice(5);
  return <section className="ws-group" aria-label="随记与待办" data-group="notebook">
    <NotebookLink/>
    <UndoList done={book.done}/>
    <ul className="ws-rows">{todos.slice(0,TOP).map(r=><li key={r.id}><div className="task-pair">
      <button type="button" className="row-mark row-check" aria-label={`办完 ${title(r)}`} title="办完" disabled={book.busy} onClick={()=>book.finish(r)}><StatusMark mark="todo"/></button>
      <button type="button" className="ws-row task-row" data-row-note={r.id} onClick={()=>book.open(r.id)}>
        <span className="ws-row-lines"><span className="ws-row-title">{title(r)}</span></span>
        {due(r) && <span className="task-row-time" data-tone={r.due_on && r.due_on <= today ? 'warn' : undefined}>{due(r)}</span>}
      </button>
    </div></li>)}</ul>
    {book.error && <p className="form-error" role="alert">{book.error}</p>}
  </section>;
}

/** 「定时」页里主人的提醒：notes 是还没响的，没读到是 null。 */
export function useReminders() {
  const {data,error,open,save} = useContext(Context) as Book;
  return {
    notes: data?.notifications.filter(n=>n.state==='待触发') ?? null, error, open,
    cancel: (n: NotificationView) => save(n.id===n.recent_id ? {op:'update',id:n.id,remind_at:''} : {op:'cancel',id:n.id}),
  };
}

function ReminderHistory() {
  const {data,open} = useContext(Context) as Book;
  if (!data) return null;
  const rows = data.notifications.filter(n=>n.state !== '待触发');
  const when = (at: string) => { const wall = wallNow(data.timezone,at); return `${dayShort(wall.slice(0,10),data.today)} ${wall.slice(11)}`; };
  return <section className="ws-group" aria-label="提醒历史">
    <ul className="ws-rows">{rows.map(n=><li key={n.id}>
      <button type="button" className="ws-row task-row" data-row-note={n.recent_id ?? n.id} onClick={()=>open(n.recent_id ?? n.id)}>
        <span className="row-mark"><Icon name="bell"/></span>
        <span className="ws-row-lines"><span className="ws-row-title">{n.name}</span><span className="ws-row-sub">{when(n.at)} · {n.state}</span></span></button>
    </li>)}</ul>
    {!rows.length && <p className="ws-empty" role="status">暂无历史提醒</p>}
  </section>;
}

const pages: Record<string,string> = {home:'随记与待办',todo:'我的待办',idea:'全部随记',search:'搜索',legacy:'旧记录',history:'提醒历史',remind:'新建提醒',newIdea:'新建随记',newTodo:'新建待办'};
export function NotebookPage({id,back,jump,alarms}: {id:string; back:()=>void; jump:(id:string,conv?:string)=>void; alarms:()=>void}) {
  const book = useContext(Context) as Book;
  const {open,data,save,busy,error,finish} = book;
  const [query,search] = useState('');

  const [tab,select] = useState(0);
  const [editing,edit] = useState<FormMode | ''>(id.endsWith(':convert') ? 'todo' : '');
  id = id.replace(/:convert$/,'');
  if (!data) return <p role="status">{error || '正在读取'}</p>;
  const row = data.entries.find(r=>r.id===id);
  const notification = data?.notifications.find(n=>n.id===id);
  const heading = pages[id] ?? (row ? label(row)+'详情' : '提醒详情');
  const mode: FormMode | '' = editing && !row && editing !== 'reschedule' ? '' : editing || (id==='newIdea'?'idea':id==='newTodo'?'todo':id==='remind'?'remind':'');
  const list = (rows:Entry[]) => rows.length ? rows.map(r=>{
    const todo = r.kind==='todo';
    const active = live(r);
    const dueText = r.due_on && data ? (r.due_on<data.today?'逾期 · '+r.due_on:r.due_on===data.today?'今天':r.due_on) : '无期限';
    const alarm = data?.notifications.find(n=>n.recent_id===r.id && n.state==='待触发');
    return <div className="nb-row" key={r.id}>
      {todo && active && <button className="icon-btn" aria-label={'完成 '+title(r)} onClick={()=>finish(r)}><StatusMark mark="todo"/></button>}
      {r.image && <img className="nb-image" src={fileUrl(r.image,'/raw')} alt=""/>}
      <button className="nb-main" data-row-note={r.id} onClick={()=>open(r.id)}>{title(r)}
        <small>{[(!active || id==='search') && label(r),todo ? dueText : time(r.created_at,data.timezone).slice(5,10),r.topic,
          r.paused ? '暂停跟进':r.review_on && data && r.review_on>data.today && r.review_on+' 再问',alarm && '有提醒'].filter(Boolean).join(' · ')}</small>
      </button>
      {!todo && active && <button className="link-btn" onClick={()=>{open(r.id+':convert');}}>转为待办</button>}
    </div>;
  }) : <small>暂无记录</small>;
  const section = (type:'todo'|'idea') => {
    const todos = type==='todo';
    const all = data.entries.filter(r=>r.kind===type);
    const rows = all.filter(live);
    if(todos) rows.sort((a,b)=>(a.due_on ?? 'z').localeCompare(b.due_on ?? 'z'));
    const tabs=todos?['未完成','已完成','已放弃']:['随记','已归档'];
    return <section>
      <div className="nb-head"><h3>{todos?'我的待办':'随记'} <span className="ws-count">{rows.length}</span></h3>
        {id==='home' && <button className="link-btn" aria-label={todos?'全部待办':'全部随记'} onClick={()=>open(type)}>全部</button>}
        <button className="icon-btn" aria-label={todos?'新建待办':'新建随记'} onClick={()=>open(todos?'newTodo':'newIdea')}><Icon name="plus"/></button></div>
      {id!=='home' && <div className="nb-actions">{tabs.map((t,i)=><button key={t} className="pill" aria-pressed={tab===i} onClick={()=>select(i)}>{t}</button>)}</div>}
      {list(id==='home'?rows.slice(0,todos?4:5):tab===0?rows:all.filter(r=>label(r)===tabs[tab]))}
    </section>;
  };
  const source = row?.src_event_ids[0];
  const pending = data?.notifications.filter(n=>n.recent_id===id && n.state==='待触发') ?? [];
  const done = () => editing ? edit('') : back();
  const form = (mode: FormMode) => <NotebookForm key={mode} mode={mode} row={row} today={data.today} timezone={data.timezone} busy={busy}
    pending={mode==='reschedule' && notification ? [notification.at] : pending.map(n=>n.at)} onClose={done} error={error} onSettle={book.calm}
    save={args=>save(mode==='reschedule' ? {...args,id} : args,()=>mode==='reschedule' ? back() : done())}/>;
  return <section className="thread" aria-label={heading}>
    <header className="thread-head"><button className="icon-btn" aria-label="返回" onClick={editing?()=>edit(''):back}><Icon name="back"/></button>
      <div className="thread-heading"><h2 className="thread-title">{heading}</h2></div>
      {id==='home' && <><button className="icon-btn" aria-label="搜索全部" onClick={()=>open('search')}><Icon name="search"/></button>
        <button className="icon-btn" aria-label="查看提醒" onClick={alarms}><Icon name="bell"/></button></>}
    </header>
    <ThreadBody><div className="nb">
      {error && !mode && <p role="alert">{error}</p>}
      {!mode && <UndoList done={row ? book.done.filter(d=>d.id===id) : book.done}/>}
      {mode ? form(mode) : id==='home' ? <>
        {section('todo')}{section('idea')}
        {data.entries.some(r=>r.kind==='legacy') && <button className="link-btn" onClick={()=>open('legacy')}>旧记录</button>}
      </>:id==='todo'||id==='idea'?section(id):id==='history'?<ReminderHistory/>:id==='legacy'?list(data.entries.filter(r=>r.kind==='legacy')):
      id==='search'?<><input type="search" aria-label="搜索原话、主题、目标和历史" placeholder="搜索原话、主题、目标和历史" value={query} onChange={e=>search(e.target.value)}/>
        {list(data.entries.filter(r=>[r.original,r.text,r.topic,r.goal,label(r)].join(' ').toLowerCase().includes(query.trim().toLowerCase())))}</>:
      row ? <>
        <h3>{title(row)}</h3><small>{[row.topic,time(row.created_at,data.timezone)].filter(Boolean).join(' · ')}</small>
        <blockquote>{row.original ?? row.text}</blockquote>
        {row.on_date && row.kind==='legacy' && <small>原日期 {row.on_date} {row.at_time}</small>}
        {source && <button className="link-btn" onClick={()=>jump(source,row.conv ?? undefined)}>回到对话</button>}
        {row.kind==='todo' && <p>截止 {row.due_on ?? '无期限'}<br/>跟进 {!live(row)?'已停止':row.paused?'等我主动提起':row.review_on ?? '按进度'}</p>}
        {data.notifications.filter(n=>n.recent_id===id).map(n=><small key={n.id}>提醒 {time(n.at,data.timezone)} · {n.state}</small>)}
        <div className="nb-actions">
          {!live(row)?<button className="pill" onClick={()=>save({op:'restore',id},book.drop)}>重新打开</button>:
          row.kind==='todo'?<>
            <button className="pill" onClick={()=>finish(row)}>完成</button>
            <button className="pill" onClick={()=>edit('todo')}>编辑待办</button>
            {row.paused || row.review_on ? <button className="pill" onClick={()=>save({op:'update',id,review_on:''})}>恢复跟进</button>:
            <button className="pill" onClick={()=>edit('pause')}>先别催</button>}
            <button className="pill" onClick={()=>save({op:'update',id,kind:'idea'})}>改为随记</button>
            <button className="link-btn" onClick={()=>save({op:'close',id,how:'dropped'})}>放弃</button>
          </>:<>
            <button className="pill" onClick={()=>edit('todo')}>转为待办</button>
            {row.kind==='idea' && <button className="pill" onClick={()=>edit('idea')}>编辑随记</button>}
            {row.kind==='idea'?<button className="pill" onClick={()=>save({op:'archive',id})}>归档</button>:
              <button className="pill" onClick={()=>save({op:'update',id,kind:'idea'})}>改为随记</button>}
          </>}
          {pending.length>0 && <button className="link-btn" onClick={()=>save({op:'update',id,notify_at:''})}>取消提醒</button>}
        </div>
      </>:notification?<><h3>{notification.name}</h3><small>{time(notification.at,data.timezone)} · {notification.state}</small>
        {notification.source_id && <button className="link-btn" onClick={()=>jump(notification.source_id as string)}>回到对话</button>}
        {notification.state==='待触发' && <div className="nb-actions"><button className="pill" onClick={()=>edit('reschedule')}>改期</button><button className="pill" onClick={()=>save({op:'cancel',id})}>取消提醒</button></div>}</>:'记录已不可用'}
    </div></ThreadBody>
  </section>;
}
