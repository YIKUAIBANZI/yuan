import { randomBytes, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { fileLine } from '@yuan/shared';
import type { Subscription } from './wake.ts';

export const cloud = z.enum(['dots','muse']);
export type Cloud = z.infer<typeof cloud>;
export const connect = z.strictObject({ provider: cloud, address: z.email().max(254), automatic: z.boolean().default(false) })
  .refine(x => x.provider === 'muse' ? /@muse\.ai$/i.test(x.address) : /@([a-z0-9-]+\.)?dotmail\.com$/i.test(x.address));
type Route = { provider: Cloud; address: string; automatic: number; state: 'waiting'|'verified'|'failed'; probe: string; expires: number };
export type Delivery = { provider: Cloud; address: string; message_id: string; token: string; text: string;
  criteria: string | null; phase: string; expires: number; kind: string; woken_at: number | null };
// 实测从事件送达到取信 18 秒和 75 秒各一次；过了这么久就当没叫醒。
const WAKE_MS = 3 * 60_000;
const HOUR_MS = 60 * 60_000;
// 这个记号后面的路径元会去读、会挂成附件，只能由元自己写，对方正文里的要换掉。
const FILE_MARK = fileLine('').trim();
export const outsideText = (text: string) => text.replaceAll(FILE_MARK, '[文件]');
export function deliveryQueue(db: Database.Database, now: () => number) {
  db.exec(`CREATE TABLE IF NOT EXISTS bridge_routes (
    provider TEXT PRIMARY KEY, address TEXT NOT NULL, automatic INTEGER NOT NULL, state TEXT NOT NULL, probe TEXT NOT NULL, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS bridge_delivery (
    message_id TEXT PRIMARY KEY REFERENCES bridge_messages(message_id),token TEXT UNIQUE NOT NULL,phase TEXT NOT NULL,expires INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS bridge_delivery_phase ON bridge_delivery(phase);
    CREATE TABLE IF NOT EXISTS bridge_subscription (id TEXT PRIMARY KEY, url TEXT NOT NULL, secret TEXT NOT NULL, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS bridge_wakes (message_id TEXT PRIMARY KEY REFERENCES bridge_messages(message_id), at INTEGER NOT NULL);`);
  const route = (p: string) => db.prepare('SELECT * FROM bridge_routes WHERE provider=?').get(p) as Route | undefined;
  const select = `SELECT m.provider,r.address,m.message_id,d.token,m.text,j.criteria,d.phase,d.expires,m.kind,w.at AS woken_at
    FROM bridge_delivery d JOIN bridge_messages m USING(message_id) JOIN bridge_routes r USING(provider)
    LEFT JOIN bridge_jobs j USING(message_id) LEFT JOIN bridge_wakes w USING(message_id) WHERE m.state='dispatching' AND d.expires>?
    AND (r.state='verified' OR (r.state='waiting' AND r.probe=m.message_id))`;
  function enqueue(id: string) {
    const row = db.prepare("SELECT provider FROM bridge_messages WHERE message_id=? AND state='pending' AND channel='default'").get(id) as {provider:string}|undefined;
    if (!row || route(row.provider)?.state !== 'verified') return;
    db.prepare("UPDATE bridge_messages SET state='dispatching' WHERE message_id=?").run(id);
    db.prepare("INSERT INTO bridge_delivery VALUES(?,?,'queued',?)").run(id,randomBytes(32).toString('hex'),now()+HOUR_MS);
  }
  const start = db.transaction((input: z.input<typeof connect>) => {
    const {provider,address,automatic} = connect.parse(input);
    const old=route(provider);
    if(old && old.state!=='failed') throw Error('already_connected');
    const id=randomUUID();
    db.prepare("INSERT INTO bridge_messages(message_id,provider,channel,kind,text,created_at,dispatch_key) VALUES(?,?,'verification','probe',?,?,?)")
      .run(id,provider,'YUAN-'+randomBytes(12).toString('hex'),now(),id);
    db.prepare("INSERT OR REPLACE INTO bridge_routes VALUES(?,?,?,'waiting',?,?)").run(provider,address,+automatic,id,now()+600000);
    // Probes are never visible through the regular inbox.
    db.prepare("UPDATE bridge_messages SET state='dispatching' WHERE message_id=?").run(id);
    db.prepare("INSERT INTO bridge_delivery VALUES(?,?,'queued',?)").run(id,randomBytes(32).toString('hex'),now()+600000);
  }).immediate;
  // A cancelled or completed entry may still be resident at the relay.
  // Persist the revocation until the relay acknowledges it or the ID expires.
  function revokeNext(p:Cloud){
    return db.prepare(`SELECT m.provider,'' AS address,m.message_id,d.token,'' AS text,NULL AS criteria,d.phase,d.expires,m.kind,NULL AS woken_at
      FROM bridge_delivery d JOIN bridge_messages m USING(message_id)
      WHERE m.provider=? AND m.state!='dispatching' AND d.phase NOT IN ('queued','closed') AND d.expires>?
      ORDER BY m.seq LIMIT 1`).get(p,now()) as Delivery|undefined;
  }
  function revoked(id:string){
    db.prepare("UPDATE bridge_delivery SET phase='closed' WHERE message_id=?").run(id);
  }
  const disconnect=db.transaction((p:string)=>{
    db.prepare("UPDATE bridge_messages SET state='cancelled' WHERE provider=? AND state='dispatching'").run(p);
    db.prepare('DELETE FROM bridge_routes WHERE provider=?').run(p);
  }).immediate;
  function contact(p:string) {
    const r=route(p);
    if(!r)return;
    return {state:r.state, address:r.address, automatic:!!r.automatic, transport:'mail', connection:r.probe, expires:r.expires,
      name:p==='dots'?'小 d':'Muse', greeting:r.state==='verified'?'邮件和 MCP 已验证':undefined};
  }
  function recover(){
    // Only the dispatcher calls this once at startup. Sending is ambiguous after a crash.
    db.prepare(`UPDATE bridge_delivery SET phase=CASE phase WHEN 'preparing' THEN 'queued' ELSE 'unknown' END
      WHERE phase IN ('preparing','sending') AND message_id IN (SELECT message_id FROM bridge_messages WHERE state='dispatching')`).run();
  }
  const expire=db.transaction(()=>{
    // 排在后面的不走表，不然前一条一卡一小时，它还没发就跟着过期。
    db.prepare(`UPDATE bridge_delivery SET expires=? WHERE phase='queued' AND message_id IN (
      SELECT m.message_id FROM bridge_messages m WHERE m.state='dispatching' AND m.kind!='probe' AND EXISTS (
        SELECT 1 FROM bridge_messages p WHERE p.provider=m.provider AND p.state='dispatching' AND p.seq<m.seq))`).run(now()+HOUR_MS);
    db.prepare("UPDATE bridge_messages SET state='failed' WHERE state='dispatching' AND message_id IN (SELECT message_id FROM bridge_delivery WHERE expires<=?)").run(now());
    db.prepare("UPDATE bridge_routes SET state='failed' WHERE state='waiting' AND expires<=?").run(now());
  });
  function active(p:Cloud) {
    return db.prepare(select+' AND m.provider=? ORDER BY m.seq LIMIT 1').get(now(),p) as Delivery|undefined;
  }
  function phase(id:string,from:string,to:string) {
    return db.prepare("UPDATE bridge_delivery SET phase=? WHERE message_id=? AND phase=? AND expires>? AND message_id IN (SELECT message_id FROM bridge_messages WHERE state='dispatching')")
      .run(to,id,from,now()).changes===1;
  }
  const finish=db.transaction((p:Cloud,token:string,answer:string,failed=false,files:string[]=[])=>{
    const row=db.prepare(select+" AND m.provider=? AND d.token=? AND d.phase IN ('sending','sent','unknown','woken','read')").get(now(),p,token) as Delivery|undefined;
    if(!row) return false;
    const text=z.string().trim().min(1).max(16000).parse(answer);
    const probe=row.kind==='probe';
    if(probe && text!==row.text) failed=true;
    const state=failed?'failed':'done';
    if(probe) db.prepare('UPDATE bridge_routes SET state=? WHERE provider=? AND probe=?').run(failed?'failed':'verified',p,row.message_id);
    db.prepare('UPDATE bridge_messages SET state=? WHERE message_id=?').run(state,row.message_id);
    db.prepare("INSERT INTO bridge_updates(message_id,request_key,lease_id,status,text,created_at) VALUES(?,'mail','mail',?,?,?)")
      .run(row.message_id,state,[outsideText(text),...files].join('\n'),now());
    return !failed;
  }).immediate;
  function waiting() {
    const row=active('dots');
    return row && ['sending','sent','unknown','woken','read'].includes(row.phase)?[row]:[];
  }
  const inbox=()=>waiting().map(packet);
  const read=(id:string)=>['woken','sent','unknown'].some(from=>phase(id,from,'read'));
  /** 小 d 来取信：给它当前这条，并记下已取。 */
  const collect=db.transaction(()=>waiting().map(row=>{
    read(row.message_id);
    return packet(row);
  })).immediate;
  const saveSubscription=db.transaction(({id,url,secret,expires}:Subscription)=>{
    db.prepare('DELETE FROM bridge_subscription').run();
    db.prepare('INSERT INTO bridge_subscription VALUES(?,?,?,?)').run(id,url,secret,expires);
  }).immediate;
  function dropSubscription(url:string) {
    db.prepare('DELETE FROM bridge_subscription WHERE url=?').run(url);
  }
  function subscription() {
    return db.prepare('SELECT * FROM bridge_subscription WHERE expires>?').get(now()) as Subscription|undefined;
  }
  const woken=db.transaction((id:string)=>{
    if(!phase(id,'preparing','woken'))return false;
    db.prepare('INSERT INTO bridge_wakes VALUES(?,?)').run(id,now());
    return true;
  }).immediate;
  /** 中继上没有这条了（它重启过，或元换了中继）：头一次退回重投，再丢就算没送成，让后面的先走。返回还投不投。 */
  const lost=db.transaction((item:Delivery)=>{
    if(!item.woken_at){
      db.prepare('INSERT INTO bridge_wakes VALUES(?,?)').run(item.message_id,now());
      return phase(item.message_id,item.phase,'unsent');
    }
    db.prepare("UPDATE bridge_messages SET state='failed' WHERE message_id=? AND state='dispatching'").run(item.message_id);
    db.prepare("UPDATE bridge_routes SET state='failed' WHERE state='waiting' AND probe=?").run(item.message_id);
    return false;
  }).immediate;
  const overslept=(item:Delivery)=>item.phase==='woken' && now()-(item.woken_at ?? 0)>=WAKE_MS;
  return { start,recover,revokeNext,revoked,disconnect,contact,enqueue,active,phase,finish,expire,inbox,collect,read,
    saveSubscription,dropSubscription,subscription,woken,lost,overslept };
}
export function packet(row:Delivery) {
  return {message_id:row.token,kind:row.kind,text:row.text,criteria:row.criteria,expires:row.expires};
}
