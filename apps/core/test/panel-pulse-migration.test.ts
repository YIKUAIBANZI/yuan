import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { Ledger } from '../src/ledger/db.ts';

// 59 是两单共同基线，60 是先落面板单的账本；新装也必须同时得到两套结构。
it.each([0, 59, 60])('面板与主动共存：从版本 %i 升级、写入、重开均保留双方数据', (version) => {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-panel-pulse-migration-'));
  const migrations = new URL('../migrations/', import.meta.url);
  let namespace: string | undefined;
  if (version > 0) {
    const old = new Database(join(dir, 'ledger.db'));
    try {
      for (const file of readdirSync(migrations).filter(f => Number.parseInt(f, 10) <= 59).sort()) {
        old.exec(readFileSync(new URL(file, migrations), 'utf8'));
      }
      old.prepare("INSERT INTO pulse_runs (at,kind,title) VALUES ('2026-12-13T02:00:00Z','do','旧主动记录')").run();
      if (version === 60) {
        old.exec(readFileSync(new URL('0060_task_panel.sql', migrations), 'utf8'));
        namespace = (old.prepare('SELECT namespace FROM task_panel_state').get() as { namespace: string }).namespace;
        old.prepare("INSERT INTO task_panel_items(item_kind,item_id,pinned,marks) VALUES ('task','old-task',1,?)").run(JSON.stringify(['重要']));
      }
      old.pragma(`user_version = ${version}`);
    } finally { old.close(); }
  }
  const backups: number[] = [];
  let ledger: Ledger | undefined;
  try {
    ledger = new Ledger(dir, { beforeMigrate: (_db, from) => backups.push(from) });
    expect(backups).toEqual(version ? [version] : []);
    if (version > 0) expect(ledger.db.prepare('SELECT title,manual FROM pulse_runs').all()).toEqual([{ title: '旧主动记录', manual: 0 }]);
    if (namespace) {
      expect(ledger.db.prepare('SELECT namespace FROM task_panel_state').get()).toEqual({ namespace });
      expect(ledger.db.prepare("SELECT pinned,marks FROM task_panel_items WHERE item_id='old-task'").get()).toEqual({ pinned: 1, marks: '["重要"]' });
    }
    namespace = (ledger.db.prepare('SELECT namespace FROM task_panel_state').get() as { namespace: string }).namespace;
    ledger.db.prepare("INSERT INTO pulse_runs (at,kind,title,manual) VALUES ('2026-12-13T18:00:00Z','do','手动夜间例外',1)").run();
    ledger.db.prepare("INSERT INTO task_panel_items(item_kind,item_id,pinned,marks) VALUES ('task','new-task',1,?)").run(JSON.stringify(['等别人']));
    ledger.db.prepare("INSERT INTO task_panel_ranks VALUES ('task','new-task','pinned',1024)").run();
    ledger.db.prepare("INSERT INTO task_panel_drop_ops VALUES ('drop','task','new-task',0,8000,'pending','2026-12-13')").run();
    expect(ledger.db.pragma('user_version', { simple: true })).toBe(Number.parseInt(readdirSync(migrations).sort().at(-1) ?? '', 10));
    ledger.close(); ledger = undefined;
    ledger = new Ledger(dir, { beforeMigrate: () => { throw new Error('已迁移账本不应重复升级'); } });
    expect(ledger.db.prepare('SELECT namespace FROM task_panel_state').get()).toEqual({ namespace });
    expect(ledger.db.prepare("SELECT pinned,marks FROM task_panel_items WHERE item_id='new-task'").get()).toEqual({ pinned: 1, marks: '["等别人"]' });
    expect(ledger.db.prepare("SELECT rank FROM task_panel_ranks WHERE item_id='new-task'").get()).toEqual({ rank: 1024 });
    expect(ledger.db.prepare("SELECT state,due_at FROM task_panel_drop_ops WHERE id='drop'").get()).toEqual({ state: 'pending', due_at: 8000 });
    expect(ledger.db.prepare("SELECT manual FROM pulse_runs WHERE title='手动夜间例外'").get()).toEqual({ manual: 1 });
  } finally { ledger?.close(); rmSync(dir, { recursive: true, force: true }); }
});
