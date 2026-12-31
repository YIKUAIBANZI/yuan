import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { Ledger } from '../src/ledger/db.ts';
import { Tickets } from '../src/ledger/tickets.ts';

it('0075：旧账本升上来能记 pause，原来的 steer、user 和别的列都还在', () => {
  const d = mkdtempSync(join(tmpdir(), 'yuan-0075-'));
  const fresh = new Ledger(d); const { id } = new Tickets(fresh).dispatch('d', { title: 't', goal: 'g', repo: null, worker: 'w', threadId: 'thr', nodeId: 'n' });
  fresh.close();
  const old = new Database(join(d, 'ledger.db'));
  old.exec("ALTER TABLE assignments DROP COLUMN cancel_kind; ALTER TABLE assignments ADD COLUMN cancel_kind TEXT CHECK(cancel_kind IN ('steer','user')); UPDATE assignments SET cancel_kind='user',process_group_id=7");
  expect(() => old.exec("UPDATE assignments SET cancel_kind='pause'")).toThrow(); old.exec('DROP TABLE ticket_versions; DROP INDEX events_quota; DROP INDEX tickets_bot; DROP INDEX inbound_assign; DROP INDEX tickets_uses; ALTER TABLE bots DROP COLUMN folder; ALTER TABLE plans DROP COLUMN project_dir; DROP INDEX events_usage'); old.pragma('user_version = 74'); old.close();
  const ledger = new Ledger(d);
  expect(new Tickets(ledger).latest(id)).toMatchObject({ cancel_kind: 'user', process_group_id: 7, worker: 'w' });
  ledger.db.exec("UPDATE assignments SET cancel_kind='pause'");
  expect(() => ledger.db.exec("UPDATE assignments SET cancel_kind='other'")).toThrow();
  ledger.close(); rmSync(d, { recursive: true, force: true });
});
