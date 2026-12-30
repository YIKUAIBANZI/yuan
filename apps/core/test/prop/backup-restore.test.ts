import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import Database from 'better-sqlite3';
import { expect, test } from 'vitest';
import { readArchiveLines } from '../../src/memory/archive.ts';
import { createBackup, tableCounts } from '../../src/ops/backup.ts';
import { restoreBackup } from '../../src/ops/restore.ts';
import { memoryFixture } from '../memory-fixture.ts';
import { forAll } from './kit.ts';


const files = (root: string) => Object.fromEntries(readdirSync(root, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
  .map((e) => join(e.parentPath, e.name)).map((p) => [relative(root, p), readFileSync(p, 'utf8')]));

test('随手写入后备份再恢复：流水、账本行数、记忆提交和快照时一样，账本里的来话都在流水里', async () => {
  const f = memoryFixture();
  f.writer.ensureMemoryRepo();
  let n = 0; let edits = 0; let checked = 0;
  await forAll((d) => d.list((x) => x.pick(['chat', 'reply', 'tool', 'memory'] as const), 1, 6), (ops) => {
    let said = '';
    for (const op of ['chat', ...ops] as const) {
      n++;
      if (op === 'chat') { const u = f.writer.user(`话 ${n}`); f.ledger.recordUser(u); said = u.event_id; }
      else if (op === 'reply') f.writer.assistant(`回 ${n}`, `turn-${n}`, [said]);
      else if (op === 'tool') f.writer.toolSummary(`工具 ${n}`, `turn-${n}`, `op-${n}`);
      else { edits++; f.writer.editMemory('profile.md', () => [{ type: 'add', section: '档案', status: 'stated', text: `事实 ${n}`, src: [said], at: '2026-12-02' }], { by: 'yuan', message: `记 ${n}`, srcEventIds: [said] }); }
    }
    const at = { lines: readArchiveLines(f.dataDir), tables: tableCounts(f.ledger.db), head: f.git('rev-parse', 'HEAD'), archive: files(join(f.dataDir, 'archive')) };
    const snapshot = createBackup({ dataDir: f.dataDir, timezone: f.config.timezone, reason: 'manual', db: f.ledger.db });
    f.writer.user('备份之后说的');
    const target = join(mkdtempSync(join(tmpdir(), 'yuan-prop-restore-')), 'data');
    restoreBackup(snapshot.dir, target);
    checked++;
    expect(files(join(target, 'archive'))).toEqual(at.archive);
    expect(readArchiveLines(target)).toEqual(at.lines);
    expect(readFileSync(join(target, 'memory', 'profile.md'), 'utf8')).toBe(f.git('show', `${at.head.trim()}:profile.md`));
    const db = new Database(join(target, 'ledger.db'), { readonly: true });
    try {
      expect(tableCounts(db)).toEqual(at.tables);
      const ids = new Set(at.lines.map((e) => e.event_id));
      const chats = db.prepare("SELECT id FROM inbound WHERE source='chat'").all() as { id: string }[];
      expect(chats.length).toBeGreaterThan(0);
      expect(chats.filter((c) => !ids.has(c.id))).toEqual([]);
    } finally { db.close(); }
  }, { runs: 4 });
  expect(checked).toBe(4);
  expect(edits).toBeGreaterThan(0);
});
