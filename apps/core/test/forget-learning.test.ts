// 忘掉：口味、学到的、夜里消化的报告里带着要忘的词，也要一起清掉。
import { expect, it, vi } from 'vitest';
import { learn } from '../src/dream/learned.ts';
import { saveRun } from '../src/dream/runs.ts';
import { signal } from '../src/feedback/index.ts';
import { listTaste, proposeTaste } from '../src/taste/store.ts';
import { forgetFixture } from './forget-fixture.ts';
import { SLOW } from './slow.ts';

vi.setConfig({ testTimeout: 30000 * SLOW });

const dump = (f: ReturnType<typeof forgetFixture>) => JSON.stringify(['taste_rules', 'learned', 'dream_runs'].map(t => f.ledger.db.prepare(`SELECT * FROM ${t}`).all()));
const taste = (f: ReturnType<typeof forgetFixture>, rule: string, quote = '原话', eventId: string | null = null) => proposeTaste(f.ledger, { domain: 'work', rule,
  evidence: [{ episodeId: null, signalId: signal(f.ledger, { targetKind: 'reply', targetId: rule, signal: 'correct' }), quote, at: '2026-11-01T00:00:00.000Z', eventId }] });
const forget = async (f: ReturnType<typeof forgetFixture>) => { const { proposal } = await f.propose(['外贸']); f.writer.forgetExecute(f.confirmation(proposal.id, proposal.digest), proposal); };
const run = (f: ReturnType<typeof forgetFixture>, lines: string[]) => saveRun(f.ledger, { job: 'taste', day: '2026-12-01', startedAt: '2026-12-01T00:00:00Z', endedAt: '2026-12-01T00:01:00Z', result: { status: 'ok', changes: lines.length, lines } });

it('口味的规则里有要忘的词，这条口味整行没了，别的口味还在', async () => {
  const f = forgetFixture();
  taste(f, '谈外贸时先报价');
  const keep = taste(f, '先说结论');
  await forget(f);
  expect(listTaste(f.ledger).map(t => t.id)).toEqual([keep]);
}, 30000);

it('口味的证据里有要忘的词，这条口味整行没了', async () => {
  const f = forgetFixture();
  taste(f, '先报价', '他说做外贸要先报价');
  const keep = taste(f, '先说结论', '别绕弯');
  await forget(f);
  expect(listTaste(f.ledger).map(t => t.id)).toEqual([keep]);
}, 30000);

it('口味的证据来自被忘掉的那句原话，这条口味整行没了', async () => {
  const f = forgetFixture();
  taste(f, '先报价', '没有关键词的话', f.source.event_id);
  const keep = taste(f, '先说结论', '别绕弯', f.other.event_id);
  await forget(f);
  expect(listTaste(f.ledger).map(t => t.id)).toEqual([keep]);
}, 30000);

it('学到的那一行、夜里报告里有要忘的词，表里搜不到原文，没命中的行还在', async () => {
  const f = forgetFixture();
  learn(f.ledger, { kind: 'taste_active', artifact: 'taste:x', line: '学到一条口味：谈外贸先报价', action: 'undo' });
  const keep = learn(f.ledger, { kind: 'taste_back', artifact: 'taste:y', line: '这条口味先收回观察：先说结论' });
  run(f, ['学到一条口味：谈外贸先报价']); run(f, ['别的任务做了点事']);
  await forget(f);
  expect(dump(f)).not.toContain('外贸');
  expect(f.ledger.db.prepare('SELECT id FROM learned').pluck().all()).toContain(keep);
  expect(f.ledger.db.prepare('SELECT report FROM dream_runs').all()).toContainEqual({ report: '["别的任务做了点事"]' });
}, 30000);
