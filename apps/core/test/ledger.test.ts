import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { Ledger } from '../src/ledger/db.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import { reconcile } from '../src/agent/reconcile.ts';

let dataDir: string;
let ledger: Ledger;
beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), 'yuan-ledger-')); ledger = new Ledger(dataDir); });
afterEach(() => { ledger.close(); rmSync(dataDir, { recursive: true, force: true }); });
it('迁移幂等、WAL、FULL、字段与 SPEC 相同', () => {
  expect(ledger.db.pragma('journal_mode', { simple: true })).toBe('wal');
  expect(ledger.db.pragma('synchronous', { simple: true })).toBe(2);
  expect(ledger.db.pragma('user_version', { simple: true })).toBe(Number(readdirSync(join(import.meta.dirname, '../migrations')).sort().at(-1)?.slice(0, 4)));
  expect(ledger.db.pragma('table_info(consolidation_runs)')).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: 'device_id', notnull: 1 }),
    expect.objectContaining({ name: 'event_ids', notnull: 1 }),
    expect.objectContaining({ name: 'commit_sha' }),
  ]));
  expect(ledger.db.pragma('table_info(memory_progress)')).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'last_consolidated_at' })]));
  expect(ledger.db.pragma('table_info(action_receipts)')).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: 'turn_id', notnull: 1 }),
    expect.objectContaining({ name: 'op_id', notnull: 1 }),
  ]));
  expect(ledger.db.pragma('table_info(redactions)')).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: 'event_id', notnull: 1 }),
    expect.objectContaining({ name: 'tail_hash', notnull: 1 }),
  ]));
  expect(ledger.db.pragma('table_info(steers)')).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'router_text' })]));
  expect(ledger.db.pragma('table_info(replies)')).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'inbound_id' })]));
  ledger.close(); ledger = new Ledger(dataDir);
  expect(ledger.pending()).toEqual([]);
});
it('对账补缺失 inbound、补回复事务且幂等，第一条 inbound 作为发布锚点', () => {
  const writer = new MemoryWriter({ dataDir, deviceId: 'mac', timezone: 'UTC' });
  const u1 = writer.user('一'); const u2 = writer.user('二');
  reconcile(dataDir, 'mac', ledger);
  expect(ledger.pending().map((r) => r.id)).toEqual([u1.event_id, u2.event_id]);
  writer.assistant('答', `turn-${u1.event_id}`, [u1.event_id, u2.event_id]);
  reconcile(dataDir, 'mac', ledger); reconcile(dataDir, 'mac', ledger);
  expect(ledger.pending()).toEqual([]);
  expect(ledger.db.prepare('SELECT * FROM replies').all()).toEqual([expect.objectContaining({ turn_id: `turn-${u1.event_id}`, inbound_id: u1.event_id })]);
});
