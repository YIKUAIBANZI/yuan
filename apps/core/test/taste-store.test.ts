import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { Ledger } from '../src/ledger/db.ts';
import { addCounter, addEvidence, listTaste, proposeTaste, tasteBlock, tasteViews, vetoTaste, type TasteEvidence } from '../src/taste/store.ts';
import { history, live } from '../src/versions/index.ts';

let ledger: Ledger;
beforeEach(() => { ledger = new Ledger(mkdtempSync(join(tmpdir(), 'yuan-taste-'))); });
afterEach(() => { ledger.close(); });

const at = (day: number, hour = 10) => `2026-11-${String(day).padStart(2, '0')}T${String(hour).padStart(2, '0')}:00:00.000Z`;
const ev = (signalId: number, episodeId: string | null, when = at(1), quote = `原话${signalId}`): TasteEvidence => ({ episodeId, signalId, quote, at: when, eventId: `evt-${signalId}` });
const learnedRows = () => ledger.db.prepare('SELECT kind,action,settled_as FROM learned ORDER BY id').all() as { kind: string; action: string | null; settled_as: string | null }[];
const status = (id: string) => listTaste(ledger).find((r) => r.id === id)?.status;
const RULE = '汇报先说结论';

it('3 件不同的事里的证据 → 生效：进口味段、versions 有 live、学到的多一行可撤的', () => {
  const id = proposeTaste(ledger, { domain: 'communication', rule: RULE, evidence: [ev(1, 'ep-a'), ev(2, 'ep-b'), ev(3, 'ep-c')] });
  expect(status(id)).toBe('active');
  expect(tasteBlock(ledger)).toContain(RULE);
  expect(live(ledger, `taste:${id}`)?.body).toBe(RULE);
  expect(learnedRows()).toEqual([{ kind: 'taste_active', action: 'undo', settled_as: null }]);
});

it('3 条证据里 2 条来自同一件事 → 还是候选，口味段为空', () => {
  const id = proposeTaste(ledger, { domain: 'communication', rule: RULE, evidence: [ev(1, 'ep-a'), ev(2, 'ep-a'), ev(3, 'ep-b')] });
  expect(status(id)).toBe('candidate');
  expect(tasteBlock(ledger)).toBe('');
  expect(learnedRows()).toEqual([]);
});

it('没有 episode 的证据：同一天算一件事，不同天算不同的事', () => {
  const sameDay = proposeTaste(ledger, { domain: 'work', rule: '同一天', evidence: [ev(1, null, at(1, 9)), ev(2, null, at(1, 15)), ev(3, null, at(1, 20))] });
  expect(status(sameDay)).toBe('candidate');
  const days = proposeTaste(ledger, { domain: 'work', rule: '三天', evidence: [ev(4, null, at(1)), ev(5, null, at(2)), ev(6, null, at(3))] });
  expect(status(days)).toBe('active');
});

it('生效后来一条反例 → 退回候选：口味段里没了，live 版本退役，学到的记一行收回', () => {
  const id = proposeTaste(ledger, { domain: 'communication', rule: RULE, evidence: [ev(1, 'ep-a'), ev(2, 'ep-b'), ev(3, 'ep-c')] });
  expect(addCounter(ledger, id, [{ episodeId: 'ep-d', signalId: 10, at: at(5) }], new Date(at(5)))).toBe('candidate');
  expect(tasteBlock(ledger)).toBe('');
  expect(live(ledger, `taste:${id}`)).toBeNull();
  expect(history(ledger, `taste:${id}`).map((v) => v.state)).toEqual(['retired']);
  expect(learnedRows().map((r) => r.kind)).toEqual(['taste_active', 'taste_back']);
});

it('退回之后要 3 件新事才重新生效，反例之前的旧证据不算', () => {
  const id = proposeTaste(ledger, { domain: 'communication', rule: RULE, evidence: [ev(1, 'ep-a', at(1)), ev(2, 'ep-b', at(1)), ev(3, 'ep-c', at(1))] });
  addCounter(ledger, id, [{ episodeId: 'ep-d', signalId: 10, at: at(5) }], new Date(at(5)));
  expect(addEvidence(ledger, id, [ev(11, 'ep-e', at(6)), ev(12, 'ep-f', at(6))], new Date(at(6)))).toBe('candidate');
  expect(addEvidence(ledger, id, [ev(13, 'ep-g', at(7))], new Date(at(7)))).toBe('active');
  expect(tasteBlock(ledger)).toContain(RULE);
});

it('同一个 signalId 的证据加两次只算一条', () => {
  const id = proposeTaste(ledger, { domain: 'communication', rule: RULE, evidence: [ev(1, 'ep-a')] });
  addEvidence(ledger, id, [ev(1, 'ep-a')]);
  expect(listTaste(ledger)[0]?.evidence).toHaveLength(1);
  expect(addEvidence(ledger, id, [ev(1, 'ep-a'), ev(2, 'ep-b')])).toBe('candidate');
});

it('否决：退役、口味段里没了、记一条 veto 反馈、生效那行学到的被了结；再否决回 false，之后加证据不复活', () => {
  const id = proposeTaste(ledger, { domain: 'communication', rule: RULE, evidence: [ev(1, 'ep-a'), ev(2, 'ep-b'), ev(3, 'ep-c')] });
  expect(vetoTaste(ledger, id)).toBe(true);
  expect(status(id)).toBe('retired');
  expect(tasteBlock(ledger)).toBe('');
  expect(ledger.db.prepare("SELECT target_kind,signal FROM feedback WHERE target_id=?").all(id)).toEqual([{ target_kind: 'taste', signal: 'veto' }]);
  expect(learnedRows()[0]).toMatchObject({ kind: 'taste_active', settled_as: 'undo' });
  expect(vetoTaste(ledger, id)).toBe(false);
  expect(addEvidence(ledger, id, [ev(4, 'ep-d'), ev(5, 'ep-e'), ev(6, 'ep-f')])).toBe('retired');
  expect(tasteBlock(ledger)).toBe('');
});

it('tasteBlock 传领域时只出那个领域', () => {
  proposeTaste(ledger, { domain: 'communication', rule: '沟通那条', evidence: [ev(1, 'ep-a'), ev(2, 'ep-b'), ev(3, 'ep-c')] });
  proposeTaste(ledger, { domain: 'work', rule: '工作那条', evidence: [ev(4, 'ep-d'), ev(5, 'ep-e'), ev(6, 'ep-f')] });
  const work = tasteBlock(ledger, ['work']);
  expect(work).toContain('工作那条');
  expect(work).not.toContain('沟通那条');
  expect(tasteBlock(ledger)).toContain('沟通那条');
});

it('tasteViews：不含否决的，生效的在前，进度和证据顺序对', () => {
  const cand = proposeTaste(ledger, { domain: 'work', rule: '候选', evidence: [ev(1, 'ep-a', at(9)), ev(2, 'ep-b', at(10))] });
  proposeTaste(ledger, { domain: 'communication', rule: '生效', evidence: [ev(3, 'ep-a', at(1)), ev(4, 'ep-b', at(2)), ev(5, 'ep-c', at(3))] });
  const gone = proposeTaste(ledger, { domain: 'work', rule: '被否决', evidence: [ev(6, 'ep-a')] });
  vetoTaste(ledger, gone);
  const views = tasteViews(ledger);
  expect(views.map((v) => v.rule)).toEqual(['生效', '候选']);
  expect(views[1]).toMatchObject({ id: cand, status: 'candidate', episodes: 2, need: 3 });
  expect(views[0]?.evidence.map((e) => e.at)).toEqual([at(3), at(2), at(1)]);
  expect(views[0]?.evidence[0]).toMatchObject({ quote: '原话5', event_id: 'evt-5' });
});
