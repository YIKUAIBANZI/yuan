import { expect, it, vi } from 'vitest';
import { forgetFixture } from './forget-fixture.ts';
import { SLOW } from './slow.ts';

vi.setConfig({ testTimeout: 30000 * SLOW });

it('忘掉：关键词在先做过的标题里，或 src_event_id 指着被忘的那句话，整行消失；不相干的还在', async () => {
  const f = forgetFixture();
  const insert = f.ledger.db.prepare("INSERT INTO pulse_runs (at,kind,title,src_event_id) VALUES ('2026-12-01T07:00:00.000Z','do',?,?)");
  insert.run('整理外贸报价', null);
  insert.run('整理发票', f.source.event_id);
  insert.run('排跑步计划', f.other.event_id);

  const { proposal } = await f.propose();
  f.writer.forgetExecute(f.confirmation(proposal.id, proposal.digest), proposal);

  expect(f.ledger.db.prepare('SELECT title FROM pulse_runs').all()).toEqual([{ title: '排跑步计划' }]);
}, 30000);
