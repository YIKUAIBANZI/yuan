// 账本里每个文本列都要说清楚：forget 擦它、专门逻辑处理它，或它本来就没有原文。新迁移加了列没归类就挂在这里。
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { Ledger } from '../src/ledger/db.ts';
import { FORGET_NO_CONTENT, FORGET_SPECIAL, FORGET_TEXT_COLUMNS } from '../src/memory/forget.ts';

const LISTS = { FORGET_TEXT_COLUMNS, FORGET_SPECIAL, FORGET_NO_CONTENT };

it('账本每个文本列都恰好落在一张清单里', () => {
  const ledger = new Ledger(mkdtempSync(join(tmpdir(), 'yuan-forget-coverage-')));
  const tables = ledger.db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").pluck().all() as string[];
  const actual = new Set<string>(); const textual = new Set<string>();
  for (const table of tables) for (const c of ledger.db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string; type: string }[]) {
    actual.add(`${table}.${c.name}`);
    if (c.type === '' || /CHAR|CLOB|TEXT|BLOB/i.test(c.type)) textual.add(`${table}.${c.name}`);
  }
  ledger.close();
  const owners = new Map<string, string[]>();
  for (const [list, map] of Object.entries(LISTS)) for (const [table, columns] of Object.entries(map)) for (const c of columns) owners.set(`${table}.${c}`, [...owners.get(`${table}.${c}`) ?? [], list]);
  expect([...textual].filter(col => !owners.has(col)), '没归类的文本列').toEqual([]);
  expect([...owners].filter(([, lists]) => lists.length > 1).map(([col, lists]) => `${col}: ${lists.join(' / ')}`), '同一列进了两张清单').toEqual([]);
  expect([...owners.keys()].filter(col => !actual.has(col)), '清单里写了账本没有的列').toEqual([]);
});
