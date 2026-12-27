import { join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { createGate } from './fakes/fake-llm.ts';
import { waitFor } from './helpers.ts';
import { boot } from './conversations-rig.ts';

it('旁聊在跑时定时任务到点：只在主线开一轮，旁聊不受影响', async () => {
  const r = await boot();
  const side = await r.open({ kind: 'side', parent: 'main' });
  const gate = createGate();
  r.fake.plan.push({ text: '旁聊慢慢答', gate, pauseAfterChars: 2 }, { text: '早报来了' });
  await r.say('旁聊在问', side.id);
  await waitFor(() => r.fake.requests.length === 1);
  const db = new Database(join(r.dir, 'ledger.db'));
  try { db.prepare("INSERT INTO schedules (id,name,kind,at,prompt,enabled,next_at,created_at,updated_at) VALUES ('sch-t','早报','once','2020-01-01T00:00:00.000Z','整理今天的日程',1,'2020-01-01T00:00:00.000Z','x','x')").run(); } finally { db.close(); }
  await waitFor(async () => (await r.replies()).length === 1, 15000);
  expect((await r.replies())[0]?.text).toContain('早报来了');
  expect(r.sql("SELECT conv FROM inbound WHERE source='schedule'")).toEqual([{ conv: null }]);
  expect(r.sql("SELECT status FROM turns WHERE conv=?", side.id)).toEqual([{ status: 'running' }]);
  expect(await r.replies(side.id)).toEqual([]);
  gate.release();
  await waitFor(async () => (await r.replies(side.id)).length === 1, 10000);
}, 40000);
