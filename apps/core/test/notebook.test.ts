import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { it, expect, afterEach } from 'vitest';
import { Ledger } from '../src/ledger/db.ts';
import { applyJot, jotSchema } from '../src/recents/jot.ts';
import { liveRecent, sweepRecents, dueReminders, markReminded } from '../src/recents/store.ts';
import { candidate, recordMention, reportBlock } from '../src/recents/review.ts';
import { dueSchedules, listSchedules } from '../src/scheduler/store.ts';
import { fillRecents } from '../src/recents/fill.ts';

const timezone = 'Asia/Shanghai';
const now = new Date('2026-12-01T16:00Z');
const after = (days: number) => new Date(+now + days * 86400000);
const dir = () => mkdtempSync(join(tmpdir(),'notebook-'));
let ledger: Ledger;
afterEach(() => ledger.close());
function write(raw: object) {
  const a = jotSchema(timezone).parse(raw);
  if (a.op === 'list' || a.op === 'asked') throw Error();
  const r = applyJot(ledger,a,{timezone,now,srcEventIds:['original']});
  if (typeof r === 'string') throw Error(r);
  return r.id;
}
it('62 → 63 重开两次，历史记录不复活，过期前未响的旧提醒只触发一次', () => {
  const root = dir();
  const db = new Database(join(root,'ledger.db'));
  const migrations = new URL('../migrations/',import.meta.url);
  for (const file of readdirSync(migrations).sort().filter(f => parseInt(f)<=62 && f.endsWith('.sql')))
    db.exec(readFileSync(new URL(file,migrations),'utf8'));
  db.pragma('user_version=62');
  for (const status of ['live','expired','done','dropped']) db.prepare(`INSERT INTO recents
    (id,text,status,source,remind_at,expires_at,touched_at,created_at,updated_at) VALUES (?,? ,?,'owner',?,?,?,?,?)`)
    .run(status,'原话',status,after(2).toISOString(),...Array(4).fill(now.toISOString()));
  db.close();
  ledger = new Ledger(root);
  sweepRecents(ledger,after(1));
  ledger.close();
  ledger = new Ledger(root);
  expect(dueReminders(ledger,after(2))).toMatchObject([{id:'live',kind:'legacy',text:'原话'}]);
  markReminded(ledger,'live',after(2));
  expect(dueReminders(ledger,after(3))).toEqual([]);
  expect(listSchedules(ledger)).toHaveLength(0);
  write({op:'restore',id:'expired'});
  expect(dueReminders(ledger,after(3))).toEqual([]);
  expect(liveRecent(ledger,'expired')).toMatchObject({kind:'idea',remind_at:after(2).toISOString()});
  expect(ledger.db.prepare('SELECT count(*) n FROM recents WHERE id=status').get()).toEqual({n:3});
});
it('一条来源可记多件，重复补记不加闹钟，转类、暂停、完成和撤销保留原话',async()=>{
  ledger = new Ledger(dir());
  const item = {op:'add',kind:'idea',text:'以后做个 App',topic:'硬件'};
  const id = write(item);
  expect(write(item)).toBe(id);
  expect(await fillRecents({ledger,timezone,now,owner:[{id:'original',text:item.text}],reply:'',complete:async()=>JSON.stringify({ops:[item,{...item,text:'蓝牙'},{...item,kind:'todo',text:'交付'},{...item,text:'响',remind_at:'2027-01-01 08:00'}]})})).toEqual({applied:1,proposed:4});
  sweepRecents(ledger,after(31));
  const change={op:'update',id,kind:'todo',goal:'跑通同步',due_on:'2026-12-03',notify_at:'2026-12-04 08:00'};
  write(change);write(change);
  write({op:'update',id,review_on:'2026-12-10'});
  expect(candidate(ledger,timezone,after(3))).toBeUndefined();
  expect(dueSchedules(ledger,after(3))).toHaveLength(1);
  expect(liveRecent(ledger,id)).toMatchObject({text:item.text,due_on:'2026-12-03',status:'live'});
  write({op:'remind',text:'取快递',notify_at:change.notify_at});
  write({op:'close',id,how:'done'});
  write({op:'restore',id});
  expect(dueSchedules(ledger,after(3))).toMatchObject([{name:'取快递'}]);
  write({op:'update',id,kind:'idea'});
  expect(liveRecent(ledger,id)).toMatchObject({kind:'idea',text:item.text,due_on:null});
});
it('满七天、发出的行、每日限额和两次无回应',()=>{
  ledger = new Ledger(dir());
  const id=write({op:'add',kind:'todo',text:'调通接口'});
  const pick=(d:number)=>candidate(ledger,timezone,after(d))?.id;
  expect(pick(6.999)).toBeUndefined();
  expect(pick(7)).toBe(id);
  reportBlock(ledger,timezone,after(7),'morning');
  recordMention(ledger,after(7));
  expect(pick(7.5)).toBeUndefined();
  expect(pick(13)).toBeUndefined();
  expect(pick(14)).toBe(id);
  reportBlock(ledger,timezone,after(14),'morning');
  recordMention(ledger,after(14));
  sweepRecents(ledger,after(31));
  expect(pick(31)).toBeUndefined();
  expect(liveRecent(ledger,id)?.status).toBe('live');
});

it('提醒写入失败整笔回滚，关闭旧通知不丢历史',()=>{
  ledger = new Ledger(dir());
  ledger.db.exec("CREATE TRIGGER reject_alarm BEFORE INSERT ON schedules BEGIN SELECT RAISE(ABORT,'test failure'); END");
  expect(()=>write({op:'add',kind:'todo',text:'交稿',notify_at:'2026-12-08 10:00'})).toThrow('test failure');
  expect(ledger.db.prepare('SELECT count(*) n FROM recents').get()).toEqual({n:0});
});

it('独立提醒同源幂等、改期可撤销，待办放弃只停关联项',()=>{
  ledger=new Ledger(dir());
  const args={op:'remind',text:'取样品',notify_at:'2026-12-02 13:00'};
  const first=write(args);
  expect(write(args)).toBe(first);
  const next=write({op:'reschedule',id:first,notify_at:'2026-12-02 14:00'});
  const id=write({op:'add',kind:'todo',text:'交样品',notify_at:args.notify_at});
  write({op:'close',id,how:'dropped'});
  expect(dueSchedules(ledger,after(1))).toMatchObject([{id:next}]);
  write({op:'cancel',id:next});
  expect(dueSchedules(ledger,after(1))).toEqual([]);
});

it('时区跨日、暂停到指定日、等待问题优先、全天最多一件',()=>{
  ledger=new Ledger(dir());
  const add=(text:string)=>write({op:'add',kind:'todo',text,due_on:'2026-12-03'});
  const id=add('交稿');
  expect(candidate(ledger,timezone,after(0.999))).toBeUndefined();
  expect(candidate(ledger,timezone,after(1))?.id).toBe(id);
  write({op:'update',id,review_on:'2026-12-05'});
  expect(candidate(ledger,timezone,after(2))).toBeUndefined();
  expect(candidate(ledger,timezone,after(3))?.id).toBe(id);
  ledger.db.prepare(`INSERT INTO waits (id,episode_id,inbound_id,turn_id,title,missing,status,asked_at)
    VALUES ('w','e','another','t','交稿','版本','open',?)`).run(now.toISOString());
  expect(candidate(ledger,timezone,after(3))).toBeUndefined();
  const other=add('测量尺寸');
  expect(candidate(ledger,timezone,after(3))?.id).toBe(other);
  reportBlock(ledger,timezone,after(3),'morning');
  recordMention(ledger,after(3));
  ledger.db.prepare("UPDATE waits SET status='resumed'").run();
  expect(candidate(ledger,timezone,after(3.9))).toBeUndefined();
  expect(candidate(ledger,timezone,after(4))?.id).toBe(id);
});

it('时钟和截止不能推断通知，跨夏令时不存在的时点被拒',()=>{
  ledger=new Ledger(dir());
  write({op:'add',kind:'context',text:'去看展',date:'2026-12-04',time:'09:00'});
  write({op:'add',kind:'todo',text:'开会',due_on:'2026-12-05'});
  expect(listSchedules(ledger)).toEqual([]);
  expect(dueReminders(ledger,after(6))).toEqual([]);
  expect(jotSchema('America/New_York').safeParse({op:'remind',text:'测量',notify_at:'2027-03-14 02:30'}).success).toBe(false);
});

it('晨报提当天行程，收尾提明天的；过完的行程只问一次，和待办合计一天一件',()=>{
  ledger=new Ledger(dir());
  const at=(s:string)=>new Date(s+':00+08:00');
  write({op:'add',kind:'context',text:'看牙',date:'2026-12-03',time:'15:00'});
  write({op:'add',kind:'context',text:'出差',date:'2026-12-04',until:'2026-12-06'});
  write({op:'add',kind:'idea',text:'防水按键'});
  const morning=reportBlock(ledger,timezone,at('2026-12-03T08:05'),'morning');
  expect(morning).toContain('15:00 · 看牙');
  expect(morning).not.toContain('出差');
  expect(morning).not.toContain('防水按键');
  expect(morning).toContain('没有可主动跟进的事');
  const evening=reportBlock(ledger,timezone,at('2026-12-03T22:30'),'evening');
  expect(evening).toMatch(/明天的行程[^]*出差/);
  expect(evening).toMatch(/刚过去的行程[^]*看牙/);
  recordMention(ledger,at('2026-12-03T22:30'));
  expect(reportBlock(ledger,timezone,at('2026-12-04T08:05'),'morning')).not.toContain('看牙');
  expect(reportBlock(ledger,timezone,at('2026-12-05T08:05'),'morning')).toMatch(/今天的行程[^]*出差/);
});

it('到期的待办排在过完的行程前面，当天问过一件就不再问另一件',()=>{
  ledger=new Ledger(dir());
  write({op:'add',kind:'context',text:'看牙',date:'2026-12-02'});
  write({op:'add',kind:'todo',text:'交稿',due_on:'2026-12-03'});
  const block=(d:number)=>reportBlock(ledger,timezone,after(d),'morning');
  expect(block(1.3)).toContain('交稿');
  recordMention(ledger,after(1.3));
  expect(block(1.9)).toContain('没有可主动跟进的事');
  expect(block(2.3)).toMatch(/刚过去的行程[^]*看牙/);
});

it('改目标，没响的提醒跟着改；单独起过名的提醒不动',()=>{
  ledger=new Ledger(dir());
  const id=write({op:'add',kind:'todo',text:'交初稿',notify_at:'2026-12-04 08:00'});
  write({op:'remind',id,text:'带上U盘',notify_at:'2026-12-04 07:00'});
  write({op:'update',id,goal:'交终稿'});
  expect(dueSchedules(ledger,after(5)).map(s=>s.prompt)).toEqual(['带上U盘','交终稿']);
});

it('误点完成后撤销，先别催和没过点的提醒都回来，过点的不补',()=>{
  ledger=new Ledger(dir());
  const id=write({op:'add',kind:'todo',text:'交稿',notify_at:'2026-12-04 08:00'});
  write({op:'remind',id,text:'先打印',notify_at:'2026-12-02 08:00'});
  write({op:'update',id,paused:true});
  const later=(raw:object,d:number)=>applyJot(ledger,jotSchema(timezone).parse(raw) as Parameters<typeof applyJot>[1],{timezone,now:after(d),srcEventIds:[]});
  write({op:'close',id,how:'done'});
  later({op:'restore',id,undo:true},1);
  expect(liveRecent(ledger,id)).toMatchObject({status:'live',paused:1});
  expect(dueSchedules(ledger,after(5)).map(s=>s.prompt)).toEqual(['交稿']);
});
