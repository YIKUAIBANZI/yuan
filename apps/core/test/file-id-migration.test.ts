import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { Ledger } from '../src/ledger/db.ts';

it('迁移旧文件 ID 及正文和结果反馈', () => {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-file-migration-'));
  const db = new Database(join(dir, 'ledger.db'));
  const migrations = new URL('../migrations/', import.meta.url);
  for (const file of readdirSync(migrations).filter(f => Number(f.slice(0, 4)) <= 58).sort()) db.exec(readFileSync(new URL(file, migrations), 'utf8'));
  db.pragma('user_version = 58');
  const ids = ['tk:sub/data.csv', 'tk:a #1.png', 'other?x%'];
  for (const id of ids) {
    db.prepare('INSERT INTO agent_files(id,ticket_id,path,name,size,created_at) VALUES (?,?,?,?,1,?)').run(id, id.startsWith('tk:') ? 'tk' : null, id, id, 'x');
    db.prepare('INSERT INTO agent_file_text(file_id,body) VALUES (?,?)').run(id, id);
    db.prepare("INSERT INTO feedback(target_kind,target_id,signal,at) VALUES ('result',?,'praise','x')").run(id);
  }
  for (const id of ['tkt_1:foo', 'tktX1:foo']) {
    db.prepare('INSERT INTO agent_files(id,ticket_id,path,name,size,created_at) VALUES (?,?,?,?,1,?)').run(id, 'tkt_1', id, id, 'x');
  }
  db.close();
  const ledger = new Ledger(dir);
  const rows = ledger.db.prepare('SELECT id,rel_path,path FROM agent_files ORDER BY rowid').all() as { id: string; rel_path: string | null; path: string }[];
  expect(rows.map(r => r.rel_path)).toEqual(['sub/data.csv', 'a #1.png', null, 'foo', null]);
  expect(rows[3]?.id).toMatch(/^file-[a-f0-9]{16}$/);
  expect(rows[4]?.id).toBe('tktX1:foo');
  for (const row of rows.slice(0, 3)) {
    expect(row.id).toMatch(/^file-[a-f0-9]{16}$/);
    expect(ledger.db.prepare('SELECT body FROM agent_file_text WHERE file_id=?').get(row.id)).toEqual({ body: row.path });
    expect(ledger.db.prepare("SELECT target_id FROM feedback WHERE target_kind='result' AND target_id=?").get(row.id)).toEqual({ target_id: row.id });
  }
  ledger.close();
});
