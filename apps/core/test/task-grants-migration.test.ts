import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { Ledger } from '../src/ledger/db.ts';

it('0073：旧账本升上来多一张 task_grants，原来的票还在，票一结束就由触发器收回', () => {
  const d = mkdtempSync(join(tmpdir(), 'yuan-0073-'));
  const fresh = new Ledger(d);
  fresh.db.prepare("INSERT INTO tickets (id,title,goal,status,mandate,created_at,updated_at) VALUES ('tkt-1','旧票','g','running','{}','now','now')").run();
  fresh.close();
  const old = new Database(join(d, 'ledger.db'));
  old.exec('DROP TRIGGER task_grants_revoke; DROP TABLE task_grants');
  // 退回 72 会把后面的也重跑一遍，0074 加的列要一起拿掉。
  old.exec('DROP INDEX pulse_runs_bot; ALTER TABLE pulse_runs DROP COLUMN bot_id; ALTER TABLE bots DROP COLUMN pulse'); old.exec('DROP TABLE ticket_versions; DROP INDEX events_quota; DROP INDEX tickets_bot; DROP INDEX inbound_assign; DROP INDEX tickets_uses; ALTER TABLE bots DROP COLUMN folder; ALTER TABLE plans DROP COLUMN project_dir; DROP INDEX events_usage'); old.pragma('user_version = 72'); old.close();

  const ledger = new Ledger(d);
  expect(ledger.db.pragma('user_version', { simple: true })).toBeGreaterThanOrEqual(73);
  const add = (id: string, scope: string) => ledger.db.prepare("INSERT INTO task_grants(id,ticket_id,target,scope,created_at) VALUES(?,'tkt-1','{}',?,'now')").run(id, scope);
  add('a', 'ticket'); add('b', 'once'); expect(() => add('c', 'forever')).toThrow();
  const revoked = () => ledger.db.prepare('SELECT revoked_at IS NOT NULL FROM task_grants ORDER BY id').pluck().all();
  ledger.db.prepare("UPDATE tickets SET status='waiting_user' WHERE id='tkt-1'").run(); expect(revoked()).toEqual([0, 0]);
  ledger.db.prepare("UPDATE tickets SET status='ended' WHERE id='tkt-1'").run(); expect(revoked()).toEqual([1, 1]);
  expect(ledger.db.prepare('SELECT title FROM tickets').pluck().all()).toEqual(['旧票']);
  ledger.close(); rmSync(d, { recursive: true, force: true });
});
