import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { FORGET_NO_CONTENT, FORGET_SPECIAL, FORGET_TEXT_COLUMNS } from '../../src/memory/forget.ts';
import type { Ledger } from '../../src/ledger/db.ts';
import { everyOne } from './kit.ts';
import { forgetRig } from './memory-forget-rig.ts';
import { SLOW } from '../slow.ts';

vi.setConfig({ testTimeout: 30000 * SLOW });
type Column = { name: string; type: string; notnull: number; pk: number; dflt_value: unknown };
const info = (ledger: Ledger, table: string) => ledger.db.prepare(`PRAGMA table_info("${table}")`).all() as Column[];
const textual = (c: Column) => c.type === '' || /CHAR|CLOB|TEXT|BLOB/i.test(c.type);
const tables = (ledger: Ledger) => ledger.db.prepare("SELECT name,sql FROM sqlite_master WHERE type='table' ORDER BY name").all() as { name: string; sql: string }[];
const schema = (ledger: Ledger) => tables(ledger).flatMap(t => info(ledger, t.name).filter(textual).map(c => [t.name, c.name] as const));

test('账本每张表的每个文本列都恰好归一张忘掉清单', () => {
  const f = forgetRig();
  const lists = [FORGET_TEXT_COLUMNS, FORGET_SPECIAL, FORGET_NO_CONTENT];
  expect(everyOne(schema(f.ledger), ([table, column]) => expect(lists.filter(l => l[table]?.includes(column))).toHaveLength(1))).toBeGreaterThan(400);
});

test('每个没声明为无原文的列单独写进关键词，确认忘掉后数据目录按字节搜不到', () => {
  const f = forgetRig(); const db = f.ledger.db;
  const term = 'zqxterm9';
  f.heard(`我说过 ${term}`);
  db.pragma('foreign_keys=OFF'); db.pragma('ignore_check_constraints=ON');
  // 全文索引和预览表有自己的生灭，另有专门的测试。
  const own = new Set(['forget_proposals', 'archive_index', 'archive_index_files']);
  // card_path 只是线索卡的路径，随卡一起撤；没有那张卡时本来就不动它。

  const virtual = new Set(tables(f.ledger).filter(t => /^CREATE VIRTUAL/i.test(t.sql)).map(t => t.name));
  const skipped = (table: string) => own.has(table) || [...virtual].some(v => table === v || table.startsWith(`${v}_`));
  const targets = schema(f.ledger).filter(([table, column]) => !skipped(table) && `${table}.${column}` !== 'threads.card_path' && !FORGET_NO_CONTENT[table]?.includes(column));
  let n = 0; const planted: string[] = []; const refused: string[] = [];
  for (const [table, column] of targets) {
    const columns = info(f.ledger, table).filter(c => c.name === column || c.notnull || c.pk);
    const fill = (c: Column) => {
      n++;
      if (c.name === column) return JSON.stringify({ note: term });
      if (!textual(c)) return 1000 + n;
      // 有的列账本按 JSON 读，占位值一律给合法 JSON。
      return ['fact_ids', 'event_ids', 'src_event_ids'].includes(c.name) ? `["f${n}"]` : `"f${n}"`;
    };
    try {
      db.prepare(`INSERT INTO "${table}"(${columns.map(c => `"${c.name}"`).join(',')}) VALUES(${columns.map(() => '?').join(',')})`).run(...columns.map(fill));
      planted.push(`${table}.${column}`);
    } catch (error) { refused.push(`${table}.${column}: ${(error as Error).message}`); }
  }
  expect(refused).toEqual([]);
  expect(planted.length).toBeGreaterThan(80);
  f.forget([term]);
  const left = planted.filter(key => {
    const [table, column] = key.split('.') as [string, string];
    return db.prepare(`SELECT 1 FROM "${table}" WHERE instr(CAST("${column}" AS TEXT),?)>0`).get(term) !== undefined;
  });
  expect(left, '这些列还留着原话').toEqual([]);
  db.pragma('wal_checkpoint(TRUNCATE)');
  const walk = (dir: string): string[] => readdirSync(dir).flatMap(name => { const p = join(dir, name); const s = lstatSync(p); return s.isDirectory() ? walk(p) : s.isFile() ? [p] : []; });
  const files = walk(f.dataDir);
  expect(files.length).toBeGreaterThan(5);
  expect(files.filter(p => readFileSync(p).includes(term))).toEqual([]);
  const history = execFileSync('git', ['-C', join(f.dataDir, 'memory'), 'log', '--all', '-p'], { encoding: 'utf8' });
  expect(history).not.toContain(term);
});
