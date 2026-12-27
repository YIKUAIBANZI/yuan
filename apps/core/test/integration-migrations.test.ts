import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { Ledger } from '../src/ledger/db.ts';

const migrations = new URL('../migrations/', import.meta.url);
it('待合的面板、主动、消息恢复迁移各有独立版本', () => {
  const versions = readdirSync(migrations).filter(f => /^\d+.*\.sql$/.test(f)).map(f => Number.parseInt(f, 10));
  expect(new Set(versions).size).toBe(versions.length);
});

it.each([0, 59, 60, 61])('组合升级从 %i 保留面板、主动、消息回执，重开不重迁', version => {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-combined-migrations-'));
  let ledger: Ledger | undefined;
  let namespace: string | undefined;
  try {
    if (version) {
      const old = new Database(join(dir, 'ledger.db'));
      try {
        for (const file of readdirSync(migrations).filter(f => Number.parseInt(f, 10) <= 59).sort()) old.exec(readFileSync(new URL(file, migrations), 'utf8'));
        old.prepare("INSERT INTO pulse_runs(at,kind,title) VALUES('2026-12-13','do','升级前主动记录')").run();
        if (version >= 60) {
          old.exec(readFileSync(new URL('0060_task_panel.sql', migrations), 'utf8'));
          namespace = (old.prepare('SELECT namespace FROM task_panel_state').get() as { namespace: string }).namespace;
          old.prepare("INSERT INTO task_panel_items(item_kind,item_id,pinned,marks) VALUES('task','old',1,?)").run(JSON.stringify(["重要"]));
        }
        if (version >= 61) old.exec(readFileSync(new URL('0061_pulse_manual.sql', migrations), 'utf8'));
        old.pragma(`user_version = ${version}`);
      } finally { old.close(); }
    }
    const backups: number[] = [];
    ledger = new Ledger(dir, { beforeMigrate: (_db, from) => backups.push(from) });
    expect(backups).toEqual(version ? [version] : []);
    if (version) expect(ledger.db.prepare('SELECT title,manual FROM pulse_runs').all()).toEqual([{ title: '升级前主动记录', manual: 0 }]);
    if (namespace) {
      expect(ledger.db.prepare('SELECT namespace FROM task_panel_state').get()).toEqual({ namespace });
      expect(ledger.db.prepare("SELECT pinned,marks FROM task_panel_items WHERE item_id='old'").get()).toEqual({ pinned: 1, marks: '["重要"]' });
    }
    expect(ledger.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('brain_waits','brain_tool_calls','task_panel_state') ORDER BY name").all()).toEqual([{ name: 'brain_tool_calls' }, { name: 'brain_waits' }, { name: 'task_panel_state' }]);
    expect(ledger.db.pragma('user_version', { simple: true })).toBe(Number.parseInt(readdirSync(migrations).sort().at(-1) ?? '', 10));
    ledger.db.prepare("INSERT INTO brain_waits VALUES('main','notice')").run();
    ledger.db.prepare("INSERT INTO brain_tool_calls VALUES('turn','call',0,'dispatch_task','{}',?)").run(JSON.stringify({ ok: true }));
    ledger.db.prepare("INSERT INTO pulse_runs(at,kind,title,manual) VALUES('2026-12-13','do','手动例外',1)").run();
    namespace = (ledger.db.prepare('SELECT namespace FROM task_panel_state').get() as { namespace: string }).namespace;
    ledger.close(); ledger = undefined;
    ledger = new Ledger(dir, { beforeMigrate: () => { throw new Error('不应重复迁移'); } });
    expect(ledger.db.prepare('SELECT namespace FROM task_panel_state').get()).toEqual({ namespace });
    expect(ledger.db.prepare('SELECT * FROM brain_waits').all()).toEqual([{ conv: 'main', notice_id: 'notice' }]);
    expect(ledger.db.prepare('SELECT result FROM brain_tool_calls').all()).toEqual([{ result: '{"ok":true}' }]);
    expect(ledger.db.prepare("SELECT manual FROM pulse_runs WHERE title='手动例外'").get()).toEqual({ manual: 1 });
  } finally { ledger?.close(); rmSync(dir, { recursive: true, force: true }); }
});
