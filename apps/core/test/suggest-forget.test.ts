import { expect, it, vi } from 'vitest';
import { replaceSuggestions } from '../src/suggest/store.ts';
import { forgetFixture } from './forget-fixture.ts';
import { SLOW } from './slow.ts';

vi.setConfig({ testTimeout: 30000 * SLOW });

const NOW = new Date('2026-12-02T02:00:00.000Z');

it('忘掉：关键词在推荐的标题、理由或要说的那句话里，整行消失；不相干的还在', async () => {
  const f = forgetFixture();
  replaceSuggestions(f.ledger, [
    { title: '给外贸客户回信', why: '他上周问过报价', ask: '帮我回信' },
    { title: '整理周五的会', why: '你说外贸转型的会还没整理', ask: '帮我整理会议纪要' },
    { title: '把报价单发出去', why: '做完还差发出去', ask: '帮我把外贸报价单发给客户' },
    { title: '预约牙医', why: '你提过想看牙', ask: '帮我约周五的牙医' },
  ], NOW);

  const { proposal } = await f.propose();
  f.writer.forgetExecute(f.confirmation(proposal.id, proposal.digest), proposal);

  const left = f.ledger.db.prepare('SELECT title FROM suggestions').all();
  expect(left).toEqual([{ title: '预约牙医' }]);
}, 30000);
