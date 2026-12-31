import { deliveryQueue, outsideText } from './delivery.ts';
import { initPairing } from './pairing.ts';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { z } from 'zod';

export const provider = z.enum(['dots', 'muse', 'duet']);
export const channel = z.string().regex(/^[\w.-]{1,64}$/);
const key = z.string().trim().min(1).max(128);
const text = z.string().trim().min(1).max(16000);
const identity = { message_id: z.uuid(), idempotency_key: key };
export const pending = z.object({ channel, since_cursor: z.int().nonnegative().default(0), limit: z.int().min(1).max(50).default(10) });
export const claim = z.object({ ...identity, lease_sec: z.int().min(1).max(3600).default(300) });
export const progress = z.object({ ...identity, lease_id: z.uuid(), text });
export const reply = progress.extend({ status: z.enum(['done', 'failed', 'needs_user']) });
const dispatch = z.object({ channel, kind: z.enum(['message', 'summary']), text, idempotency_key: key });
type Provider = z.infer<typeof provider>;

export function openMailbox(path: string, now = Date.now) {
  const db = new Database(path);
  db.exec(`
    CREATE TABLE IF NOT EXISTS bridge_messages (
      seq INTEGER PRIMARY KEY, message_id TEXT UNIQUE NOT NULL, provider TEXT NOT NULL,
      channel TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, created_at INTEGER NOT NULL,
      state TEXT NOT NULL DEFAULT 'pending', lease_id TEXT, lease_until INTEGER,
      dispatch_key TEXT NOT NULL, UNIQUE(provider, dispatch_key)
    );
    CREATE INDEX IF NOT EXISTS bridge_pending ON bridge_messages(provider,channel,seq);
    CREATE TABLE IF NOT EXISTS bridge_updates (
      seq INTEGER PRIMARY KEY, message_id TEXT NOT NULL REFERENCES bridge_messages(message_id),
      request_key TEXT NOT NULL, lease_id TEXT NOT NULL, status TEXT NOT NULL, text TEXT NOT NULL,
      created_at INTEGER NOT NULL, UNIQUE(message_id,request_key)
    );
    CREATE TABLE IF NOT EXISTS bridge_jobs (
      message_id TEXT PRIMARY KEY REFERENCES bridge_messages(message_id),
      scope TEXT NOT NULL, criteria TEXT NOT NULL, reason TEXT NOT NULL,
      verdict TEXT, summary TEXT
    );
    CREATE TABLE IF NOT EXISTS bridge_sources (
      message_id TEXT PRIMARY KEY REFERENCES bridge_jobs(message_id), turn TEXT NOT NULL, query TEXT
    );
    CREATE INDEX IF NOT EXISTS bridge_source_turn ON bridge_sources(turn);
    CREATE TABLE IF NOT EXISTS bridge_reports (
      scope TEXT NOT NULL, turn TEXT NOT NULL, body TEXT NOT NULL, audit TEXT NOT NULL,
      created_at INTEGER NOT NULL, published_at INTEGER, PRIMARY KEY(scope,turn)
    );
    CREATE VIEW IF NOT EXISTS bridge_pairs AS
      SELECT j.scope,s.turn FROM bridge_sources s JOIN bridge_jobs j USING(message_id)
      JOIN bridge_messages m USING(message_id) GROUP BY j.scope,s.turn
      HAVING count(DISTINCT m.provider)=2;
    CREATE TABLE IF NOT EXISTS bridge_claims (
      message_id TEXT NOT NULL REFERENCES bridge_messages(message_id), request_key TEXT NOT NULL,
      lease_id TEXT NOT NULL, lease_sec INTEGER NOT NULL, PRIMARY KEY(message_id,request_key)
    );
    CREATE TABLE IF NOT EXISTS bridge_queue (
      cursor INTEGER PRIMARY KEY AUTOINCREMENT, message_id TEXT UNIQUE NOT NULL REFERENCES bridge_messages(message_id)
    );
  `);
  const pairing = initPairing(db, now);
  const delivery = deliveryQueue(db, now);
  const contact = (p: Provider) => delivery.contact(p) ?? pairing.contact(p);
  function bind(target: Provider) {
    provider.parse(target);
    function get(id: string) {
      const row = db.prepare('SELECT * FROM bridge_messages WHERE provider=? AND message_id=?').get(target,id) as
        { state: string; lease_id: string | null; lease_until: number | null } | undefined;
      if (!row) throw new Error('message_not_found');
      return row;
    }
    function active(row: ReturnType<typeof get>, at: number) {
      return row.state === 'claimed' && (row.lease_until ?? 0) > at;
    }
    // 只带同一联系人、同一频道之前已完成的直聊，不混入元的派活或私有验收记录。
    function context(id: string) {
      return db.prepare(`SELECT prev.text AS question,u.text AS answer FROM bridge_messages current
        JOIN bridge_messages prev ON prev.provider=current.provider AND prev.channel=current.channel AND prev.seq<current.seq
        JOIN bridge_updates u ON u.message_id=prev.message_id AND u.status='done'
        WHERE current.message_id=? AND current.kind='message' AND prev.kind='message'
        ORDER BY prev.seq DESC LIMIT 3`).all(id).reverse();
    }
    const box = {
      send: db.transaction((input: z.input<typeof dispatch>, task = false) => {
        const m = dispatch.parse(input);
        const kind = task ? 'task' : m.kind;
        const inserted = db.prepare(`INSERT INTO bridge_messages(message_id,provider,channel,kind,text,created_at,dispatch_key)
          VALUES(?,?,?,?,?,?,?) ON CONFLICT(provider,dispatch_key) DO NOTHING`)
          .run(randomUUID(),target,m.channel,kind,m.text,now(),m.idempotency_key);
        const old = db.prepare('SELECT message_id,channel,kind,text FROM bridge_messages WHERE provider=? AND dispatch_key=?')
          .get(target,m.idempotency_key) as { message_id: string; channel: string; kind: string; text: string };
        if (old.channel !== m.channel || old.kind !== kind || old.text !== m.text) throw new Error('key_conflict');
        if (inserted.changes && !task) delivery.enqueue(old.message_id);
        return { message_id: old.message_id };
      }).immediate,
      // 游标是「变得能领」的先后，不是写信的先后：领走时出队，租约过期或草稿后来才批的，这时排到最后。
      list: db.transaction((input: z.input<typeof pending>) => {
        pairing.check(target);
        const q = pending.parse(input);
        const open = `provider=@target AND channel=@channel AND (state='pending' OR (state='claimed' AND lease_until<=@at))`;
        const at = now();
        db.prepare(`INSERT INTO bridge_queue(message_id) SELECT message_id FROM bridge_messages
          WHERE ${open} AND message_id NOT IN (SELECT message_id FROM bridge_queue) ORDER BY seq`).run({ target, channel: q.channel, at });
        const messages = db.prepare(`SELECT cursor,message_id,channel,kind,text,created_at,
          (SELECT criteria FROM bridge_jobs j WHERE j.message_id=bridge_messages.message_id) AS criteria
          FROM bridge_messages JOIN bridge_queue USING(message_id) WHERE ${open} AND cursor>@since
          ORDER BY cursor LIMIT @limit`).all({ target, channel: q.channel, at, since: q.since_cursor, limit: q.limit });
        return { messages };
      }).immediate,
      claim: db.transaction((input: z.input<typeof claim>) => {
        pairing.check(target);
        const { message_id: id, idempotency_key: k, lease_sec: seconds } = claim.parse(input);
        const row = get(id);
        const at = now();
        const old = db.prepare('SELECT lease_id,lease_sec FROM bridge_claims WHERE message_id=? AND request_key=?')
          .get(id,k) as { lease_id: string; lease_sec: number } | undefined;
        if (old) {
          if (old.lease_sec !== seconds) throw new Error('key_conflict');
          if (!active(row,at) || old.lease_id !== row.lease_id) throw new Error('lease_expired');
          return { lease_id: old.lease_id, lease_until: row.lease_until, context: context(id) };
        }
        if (active(row,at) || !['pending','claimed'].includes(row.state)) throw new Error('unavailable');
        const lease_id = randomUUID();
        const lease_until = at + seconds * 1000;
        db.prepare('INSERT INTO bridge_claims VALUES(?,?,?,?)').run(id,k,lease_id,seconds);
        db.prepare('DELETE FROM bridge_queue WHERE message_id=?').run(id);
        db.prepare("UPDATE bridge_messages SET state='claimed',lease_id=?,lease_until=? WHERE message_id=?").run(lease_id,lease_until,id);
        return { lease_id, lease_until, context: context(id) };
      }).immediate,
      update: db.transaction((input: z.input<typeof progress> | z.input<typeof reply>) => {
        pairing.check(target);
        const status = 'status' in input ? reply.parse(input).status : 'progress';
        const { message_id: id, lease_id, text: raw, idempotency_key: k } = progress.parse(input);
        const text = outsideText(raw);
        const row = get(id);
        const old = db.prepare('SELECT lease_id,status,text FROM bridge_updates WHERE message_id=? AND request_key=?')
          .get(id,k) as { lease_id: string; status: string; text: string } | undefined;
        if (old) {
          if (old.lease_id !== lease_id || old.status !== status || old.text !== text) throw new Error('key_conflict');
          return { status, duplicate: true };
        }
        const at = now();
        if (!active(row,at) || row.lease_id !== lease_id) throw new Error('lease_expired');
        db.prepare('INSERT INTO bridge_updates(message_id,request_key,lease_id,status,text,created_at) VALUES(?,?,?,?,?,?)')
          .run(id,k,lease_id,status,text,at);
        if (status !== 'progress') db.prepare('UPDATE bridge_messages SET state=?,lease_id=NULL,lease_until=NULL WHERE message_id=?').run(status,id);
        return { status, duplicate: false };
      }).immediate,
      inspect(id: string) {
        const { state, lease_until } = get(id);
        const updates = db.prepare('SELECT status,text,created_at FROM bridge_updates WHERE message_id=? ORDER BY seq').all(id);
        return { state: state === 'claimed' && (lease_until ?? 0) <= now() ? 'pending' : state, updates };
      },
    };
    return {
      ...box,
      send: (input: z.input<typeof dispatch>) => box.send(input),
      propose: db.transaction((scope: string, task: { text: string; criteria: string; reason: string; key: string; publicQuery?: string | undefined }, turn?: string) => {
        const result = box.send({ kind: 'message', channel: 'default', text: task.text, idempotency_key: task.key }, true);
        const id = result.message_id;
        const job = db.prepare('SELECT scope,criteria,reason FROM bridge_jobs WHERE message_id=?').get(id) as
          { scope: string; criteria: string; reason: string } | undefined;
        if (job) {
          if (job.scope !== scope || job.criteria !== task.criteria || job.reason !== task.reason) throw new Error('key_conflict');
        } else {
          const route=delivery.contact(target);
          if(route?.state==='verified' && route.automatic) delivery.enqueue(id);
          else db.prepare("UPDATE bridge_messages SET state='draft' WHERE message_id=?").run(id);
          db.prepare('INSERT INTO bridge_jobs(message_id,scope,criteria,reason) VALUES(?,?,?,?)').run(id,scope,task.criteria,task.reason);
          if (turn && route?.state==='verified' && route.automatic)
            db.prepare('INSERT INTO bridge_sources VALUES(?,?,?)').run(id,turn,task.publicQuery ?? null);
        }
        return { ...result, state: get(id).state };
      }).immediate,
    };
  }
  function history(target?: Provider, scope?: string) {
    const rows = db.prepare(`SELECT m.message_id,m.provider,m.kind,m.text,m.created_at,j.criteria,j.reason,j.verdict,j.summary,
      CASE d.phase WHEN 'unsent' THEN 'queued' ELSE d.phase END AS phase
      FROM bridge_messages m LEFT JOIN bridge_jobs j USING(message_id) LEFT JOIN bridge_delivery d USING(message_id)
      WHERE (? IS NULL OR m.provider=?) AND (? IS NULL OR j.scope=?) AND m.channel='default'
      ORDER BY m.seq DESC LIMIT 80`).all(target ?? null,target ?? null,scope ?? null,scope ?? null) as
      { message_id: string; provider: Provider; kind: string; text: string; created_at: number; criteria: string | null;
        reason: string | null; verdict: string | null; summary: string | null }[];
    return rows.reverse().map(row => ({ ...row, ...bind(row.provider).inspect(row.message_id) }));
  }
  function matches(p:Provider,connection?:string) {
    const r=delivery.contact(p);
    return (r?.state==='verified'?r.connection:undefined)===connection;
  }
  const chat=db.transaction((target:Provider,text:string,key:string,connection?:string)=>{
    if(!matches(target,connection)) return;
    return bind(target).send({kind:'message',channel:'default',text,idempotency_key:'chat-'+key});
  }).immediate;
  const decide=db.transaction((id: string, approve: boolean, connection?:string) => {
    const target=db.prepare('SELECT provider FROM bridge_messages WHERE message_id=?').pluck().get(id) as Provider|undefined;
    if(!target || (approve && !matches(target,connection)))return false;
    const ok=db.prepare("UPDATE bridge_messages SET state=? WHERE message_id=? AND state='draft' AND kind='task'")
      .run(approve ? 'pending' : 'cancelled',id).changes === 1;
    if(ok && approve) delivery.enqueue(id);
    return ok;
  }).immediate;
  function nextReview() {
    return db.prepare(`SELECT m.message_id,m.text,j.criteria,u.text AS answer
      FROM bridge_messages m JOIN bridge_jobs j USING(message_id) JOIN bridge_updates u USING(message_id)
      WHERE m.state='done' AND u.status='done' AND j.verdict IS NULL
      AND NOT EXISTS (SELECT 1 FROM bridge_sources s JOIN bridge_pairs p ON p.turn=s.turn
        WHERE s.message_id=m.message_id AND p.scope=j.scope) ORDER BY u.seq LIMIT 1`).get() as
      { message_id: string; text: string; criteria: string; answer: string } | undefined;
  }
  function review(id: string, verdict: string, summary: string) {
    db.prepare('UPDATE bridge_jobs SET verdict=?,summary=? WHERE message_id=? AND verdict IS NULL').run(verdict,summary,id);
  }
  function previews() {
    const latest = db.prepare(`SELECT m.state,substr(COALESCE(u.text,m.text),1,90) AS text,
      COALESCE(u.created_at,m.created_at) AS at FROM bridge_messages m
      LEFT JOIN bridge_updates u ON u.seq=(SELECT max(seq) FROM bridge_updates WHERE message_id=m.message_id)
      WHERE m.provider=? AND m.channel='default' ORDER BY at DESC,m.seq DESC LIMIT 1`);
    const drafts = db.prepare("SELECT count(*) FROM bridge_messages WHERE provider=? AND state='draft'").pluck();
    return Object.fromEntries(provider.options.map(target => [target, { contact: contact(target), last: latest.get(target), drafts: drafts.get(target) }]));
  }
  return { pairing, chat, contact, delivery, bind, history, decide, nextReview, review, previews, close: () => db.close() };
}
