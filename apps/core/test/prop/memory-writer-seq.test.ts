import { expect, test, vi } from 'vitest';
import { readArchiveLines } from '../../src/memory/archive.ts';
import { MemoryWriter } from '../../src/memory/writer.ts';
import { breakLedger, forgetRig } from './memory-forget-rig.ts';
import { SLOW } from '../slow.ts';

vi.setConfig({ testTimeout: 30000 * SLOW });

test('忘掉做到一半就重启，新来的话也拿到没用过的编号并照常排队', () => {
  const f = forgetRig();
  const said = [f.heard('今天天气'), f.heard('暗号甲在这里'), f.heard('再说一遍暗号甲')].map(u => u.event_id);
  const c = f.confirmed(['暗号甲']);
  const mend = breakLedger(f.ledger.db, "UPDATE OF terms_json ON forget_proposals WHEN NEW.terms_json IS NULL AND OLD.terms_json IS NOT NULL");
  expect(() => f.writer.forgetExecute(c.confirmation, c.proposal)).toThrow('forget_failed');
  mend();
  expect(readArchiveLines(f.dataDir).map(e => e.event_id)).toEqual(said.slice(0, 1));
  const restarted = new MemoryWriter({ dataDir: f.dataDir, deviceId: f.config.agent.device_id, timezone: f.config.timezone });
  const next = restarted.user('重启以后的新话'); f.ledger.recordUser(next);
  expect(said, '新编号不能是用过的').not.toContain(next.event_id);
  expect(f.ledger.db.prepare('SELECT body,processed FROM inbound WHERE id=?').get(next.event_id)).toEqual({ body: '重启以后的新话', processed: 0 });
});
