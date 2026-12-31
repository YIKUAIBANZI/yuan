import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { Ledger } from '../src/ledger/db.ts';

it('0076：旧账本升上来，还开着的凭据提醒卡收掉，别的提醒卡不动', () => {
  const d = mkdtempSync(join(tmpdir(), 'yuan-0076-'));
  new Ledger(d).close();
  const old = new Database(join(d, 'ledger.db'));
  for (const id of ['credentials:asg-1', 'completion:asg-1']) old.prepare("INSERT INTO inbox_items VALUES(?,'alert','tkt-1','{}','open','now')").run(id);
  old.exec('DROP TABLE ticket_versions; DROP INDEX events_quota; DROP INDEX tickets_bot; DROP INDEX inbound_assign; DROP INDEX tickets_uses; ALTER TABLE bots DROP COLUMN folder; ALTER TABLE plans DROP COLUMN project_dir; DROP INDEX events_usage'); old.pragma('user_version = 75'); old.close();

  const ledger = new Ledger(d);
  expect(ledger.db.prepare('SELECT id,status FROM inbox_items ORDER BY id').all()).toEqual([{ id: 'completion:asg-1', status: 'open' }, { id: 'credentials:asg-1', status: 'resolved' }]);
  ledger.close(); rmSync(d, { recursive: true, force: true });
});
