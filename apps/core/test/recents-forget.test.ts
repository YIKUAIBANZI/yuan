import { expect, it, vi } from 'vitest';
import { addRecent } from '../src/recents/store.ts';
import { forgetFixture } from './forget-fixture.ts';
import { SLOW } from './slow.ts';

vi.setConfig({ testTimeout: 30000 * SLOW });

const NOW = new Date('2026-12-02T02:00:00.000Z');

it('忘掉：关键词在浅记的文字或话题里、或来源是被忘掉的那句原话，整行消失；不相干的还在', async () => {
  const f = forgetFixture();
  const add = (o: { text: string; topic?: string; src?: string[] }) => addRecent(f.ledger, { text: o.text, ...(o.topic && { topic: o.topic }), source: 'owner', srcEventIds: o.src ?? [], timezone: 'Asia/Shanghai', now: NOW }).id;
  const byText = add({ text: '下周见外贸客户' });
  const byTopic = add({ text: '周五开会', topic: '外贸转型' });
  const bySource = add({ text: '没有关键词的近况', src: [f.source.event_id] });
  const kept = add({ text: '周末去跑步', src: [f.other.event_id] });
  const keptNoSrc = add({ text: '最近睡得晚' });

  const { proposal } = await f.propose();
  f.writer.forgetExecute(f.confirmation(proposal.id, proposal.digest), proposal);

  const ids = (f.ledger.db.prepare('SELECT id FROM recents').all() as { id: string }[]).map((r) => r.id).sort();
  expect(ids).toEqual([kept, keptNoSrc].sort());
  for (const gone of [byText, byTopic, bySource]) expect(ids).not.toContain(gone);
  expect(f.ledger.db.prepare("SELECT COUNT(*) AS n FROM recents WHERE text LIKE '%已忘掉%'").get()).toEqual({ n: 0 });
}, 30000);

it('遗忘命中原话时清掉待办和关联闹钟中的改名目标', async()=>{
  const f=forgetFixture();
  const row=addRecent(f.ledger,{text:'原始条目',source:'owner',srcEventIds:[],timezone:'Asia/Shanghai',now:NOW});
  f.ledger.db.prepare("UPDATE recents SET original='外贸',goal='归还样品',kind='todo' WHERE id=?").run(row.id);
  f.ledger.db.prepare(`INSERT INTO schedules(id,name,kind,prompt,enabled,at,created_at,updated_at,recent_id,purpose)
    VALUES('test','归还样品','once','归还样品',1,?,?,?,?,'reminder')`).run(NOW.toISOString(),NOW.toISOString(),NOW.toISOString(),row.id);
  const { proposal } = await f.propose();
  f.writer.forgetExecute(f.confirmation(proposal.id, proposal.digest), proposal);
  expect(f.ledger.db.prepare("SELECT name,prompt,enabled FROM schedules WHERE id='test'").get())
    .toEqual({name:'已遗忘',prompt:'',enabled:0});
});
