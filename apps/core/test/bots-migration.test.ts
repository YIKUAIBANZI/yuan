import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import { Ledger } from '../src/ledger/db.ts';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** 停在 0049 的库：一条旁聊、一条直连，各带一条 inbound 和一张票。 */
function oldLedger() {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-mig-')); dirs.push(dir);
  const db = new Database(join(dir, 'ledger.db'));
  const migrations = new URL('../migrations/', import.meta.url);
  for (const f of readdirSync(migrations).filter((f) => Number(f.slice(0, 4)) <= 49).sort()) db.exec(readFileSync(new URL(f, migrations), 'utf8'));
  db.pragma('user_version = 49');
  const conv = db.prepare('INSERT INTO conversations(id,kind,parent_id,title,agent,position,created_at,seed) VALUES(?,?,?,?,?,?,?,?)');
  conv.run('cnv-side', 'side', null, '旁聊', null, 1, '2026-12-01T00:00:00Z', '种子');
  conv.run('cnv-direct', 'agent', null, '直连', 'kimi', 2, '2026-12-01T00:00:01Z', null);
  const inbound = db.prepare('INSERT INTO inbound(id,source,body,created_at,thread_id) VALUES(?,?,?,?,?)');
  inbound.run('in-1', 'chat', '旁聊里的话', '2026-12-01T00:01:00Z', 'thr-cnv-side');
  inbound.run('in-2', 'chat', '直连里的话', '2026-12-01T00:01:01Z', 'thr-cnv-direct');
  const ticket = db.prepare('INSERT INTO tickets(id,title,goal,status,mandate,created_at,updated_at,origin_thread_id) VALUES(?,?,?,?,?,?,?,?)');
  ticket.run('tk-1', '旁聊的票', '目标', 'queued', '{}', '2026-12-01T00:02:00Z', '2026-12-01T00:02:00Z', 'thr-cnv-side');
  ticket.run('tk-2', '直连的票', '目标', 'queued', '{}', '2026-12-01T00:02:01Z', '2026-12-01T00:02:01Z', 'thr-cnv-direct');
  const rowids = db.prepare('SELECT id,rowid FROM conversations ORDER BY rowid').all();
  db.close();
  return { dir, rowids };
}

it('0049 升到 0050：旧对话的列和行序原样保留', () => {
  const { dir, rowids } = oldLedger();
  const ledger = new Ledger(dir);
  try {
    const db = ledger.db;
    expect(db.pragma('user_version', { simple: true })).toBeGreaterThanOrEqual(50);
    expect(db.prepare('SELECT id,rowid FROM conversations ORDER BY rowid').all()).toEqual(rowids);
    expect(db.prepare('SELECT * FROM conversations WHERE id=?').get('cnv-side')).toMatchObject({ kind: 'side', title: '旁聊', seed: '种子', position: 1, pinned: 0, archived_at: null, bot_id: null });
    expect(db.prepare('SELECT * FROM conversations WHERE id=?').get('cnv-direct')).toMatchObject({ kind: 'agent', agent: 'kimi', position: 2 });
    expect(db.prepare('SELECT id,conv FROM inbound ORDER BY id').all()).toEqual([{ id: 'in-1', conv: 'cnv-side' }, { id: 'in-2', conv: 'cnv-direct' }]);
    expect(db.prepare('SELECT id,conv FROM tickets ORDER BY id').all()).toEqual([{ id: 'tk-1', conv: 'cnv-side' }, { id: 'tk-2', conv: 'cnv-direct' }]);
  } finally { ledger.db.close(); }
});

it('0050 之后能插 kind=bot 的对话，bots 表在', () => {
  const ledger = new Ledger(oldLedger().dir);
  try {
    const db = ledger.db;
    db.prepare("INSERT INTO bots(id,name,role,status,created_at) VALUES('bot-1','记账','帮主人记账','live','2026-12-04T00:00:00Z')").run();
    db.prepare("INSERT INTO conversations(id,kind,title,position,created_at,bot_id) VALUES('cnv-bot','bot','记账',3,'2026-12-04T00:00:00Z','bot-1')").run();
    expect(db.prepare('SELECT kind,bot_id FROM conversations WHERE id=?').get('cnv-bot')).toEqual({ kind: 'bot', bot_id: 'bot-1' });
    expect(() => db.prepare("INSERT INTO conversations(id,kind,position,created_at) VALUES('cnv-x','group',4,'2026-12-04T00:00:00Z')").run()).toThrow();
  } finally { ledger.db.close(); }
});

it('0050 之后新插的 inbound 和票，触发器照旧按线程号填 conv', () => {
  const ledger = new Ledger(oldLedger().dir);
  try {
    const db = ledger.db;
    db.prepare("INSERT INTO conversations(id,kind,title,position,created_at) VALUES('cnv-new','side','新',3,'2026-12-04T00:00:00Z')").run();
    db.prepare("INSERT INTO inbound(id,source,body,created_at,thread_id) VALUES('in-new','chat','话','2026-12-04T00:01:00Z','thr-cnv-new')").run();
    db.prepare("INSERT INTO tickets(id,title,goal,status,mandate,created_at,updated_at,origin_thread_id) VALUES('tk-new','票','目标','queued','{}','2026-12-04T00:01:00Z','2026-12-04T00:01:00Z','thr-cnv-new')").run();
    expect(db.prepare('SELECT conv FROM inbound WHERE id=?').get('in-new')).toEqual({ conv: 'cnv-new' });
    expect(db.prepare('SELECT conv FROM tickets WHERE id=?').get('tk-new')).toEqual({ conv: 'cnv-new' });
  } finally { ledger.db.close(); }
});
