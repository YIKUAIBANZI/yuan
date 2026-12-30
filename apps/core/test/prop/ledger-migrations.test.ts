import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, it, vi } from 'vitest';
import { Ledger } from '../../src/ledger/db.ts';
import { everyOne } from './kit.ts';

const dir = new URL('../../migrations/', import.meta.url);
const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
const schema = (db: Database.Database) => db.prepare("SELECT type,name,sql FROM sqlite_master ORDER BY type,name").all();
const has = (db: Database.Database, table: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);

// 只为快：每次升级几十个事务，落盘同步与被测的事无关。
const pragma = Database.prototype.pragma;
vi.spyOn(Database.prototype, 'pragma').mockImplementation(function (this: Database.Database, source, options) { return pragma.call(this, source === 'synchronous = FULL' ? 'synchronous = OFF' : source, options); });

it('任意两个迁移文件编号都不同', () => {
  const n = everyOne(files.flatMap((a, i) => files.slice(i + 1).map((b) => [a, b] as const)), ([a, b]) => expect(Number.parseInt(a, 10)).not.toBe(Number.parseInt(b, 10)));
  expect(n).toBe(files.length * (files.length - 1) / 2);
  expect(files.length).toBeGreaterThan(60);
});

it('从任一旧版本升级都得到同一套结构，旧数据还在，重开不再迁', () => {
  // 参照：按文件名顺序一个不漏地执行，不看版本号。
  const ref = new Database(':memory:');
  const snapshots: { version: number; bytes: Buffer | null }[] = [{ version: 0, bytes: null }];
  for (const file of files) {
    ref.exec(readFileSync(new URL(file, dir), 'utf8'));
    ref.pragma(`user_version = ${Number.parseInt(file, 10)}`);
    snapshots.push({ version: Number.parseInt(file, 10), bytes: ref.serialize() });
  }
  const expected = schema(ref); ref.close();
  const root = mkdtempSync(join(tmpdir(), 'yuan-prop-migrations-'));
  let kept = 0;
  try {
    const n = everyOne(snapshots.entries(), ([i, { version, bytes }]) => {
      const at = mkdtempSync(join(root, `${i}-`));
      const rows: [string, string][] = [];
      if (bytes) {
        writeFileSync(join(at, 'ledger.db'), bytes);
        const old = new Database(join(at, 'ledger.db'));
        if (has(old, 'threads')) { old.prepare("INSERT INTO threads(id,status,updated_at) VALUES ('旧话题','open','t')").run(); rows.push(['threads', "SELECT 1 FROM threads WHERE id='旧话题'"]); }
        if (has(old, 'pulse_runs')) { old.prepare("INSERT INTO pulse_runs(at,kind,title) VALUES ('t','do','旧主动')").run(); rows.push(['pulse', "SELECT 1 FROM pulse_runs WHERE title='旧主动'"]); }
        if (has(old, 'brain_waits')) { old.prepare("INSERT INTO brain_waits VALUES('main','旧回执')").run(); rows.push(['waits', "SELECT 1 FROM brain_waits WHERE notice_id='旧回执'"]); }
        old.close();
      }
      const ledger = new Ledger(at);
      try {
        expect(schema(ledger.db), `从版本 ${version} 升级`).toEqual(expected);
        for (const [, sql] of rows) { expect(ledger.db.prepare(sql).get()).toBeDefined(); kept++; }
      } finally { ledger.close(); }
      new Ledger(at, { beforeMigrate: () => { throw new Error(`版本 ${version} 升级后重开又迁了`); } }).close();
    });
    expect(n).toBe(files.length + 1);
    expect(kept).toBeGreaterThan(40);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
