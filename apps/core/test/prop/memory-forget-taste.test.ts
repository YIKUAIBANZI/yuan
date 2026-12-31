import { expect, test, vi } from 'vitest';
import { live } from '../../src/versions/index.ts';
import { saveRun } from '../../src/dream/runs.ts';
import { signal } from '../../src/feedback/index.ts';
import { addCounter, addEvidence, listTaste, proposeTaste, vetoTaste } from '../../src/taste/store.ts';
import { everyOne, product } from './kit.ts';
import { forgetRig } from './memory-forget-rig.ts';
import { SLOW } from '../slow.ts';

vi.setConfig({ testTimeout: 30000 * SLOW });
function learned() {
  const f = forgetRig();
  const evidence = ['一', '二', '三'].map((n, i) => ({ episodeId: `e${i}`, signalId: i + 1, quote: '短一点', at: new Date().toISOString(), eventId: f.heard(`第${n}次提到暗号甲`).event_id }));
  const id = proposeTaste(f.ledger, { domain: 'communication', rule: '回话先给结论', evidence });
  expect(listTaste(f.ledger).map(r => r.status)).toEqual(['active']);
  expect(live(f.ledger, `taste:${id}`)?.body).toBe('回话先给结论');
  f.forget(['暗号甲']);
  expect(listTaste(f.ledger)).toEqual([]);
  return { ...f, id };
}

test('口味随来源删掉后没有它的生效版本', () => {
  const f = learned();
  expect(live(f.ledger, `taste:${f.id}`)).toBeFalsy();
});

test('口味随来源删掉后规则文字在账本里也没了', () => {
  const f = learned();
  const rows = [...f.ledger.db.prepare('SELECT body AS t FROM versions').all(), ...f.ledger.db.prepare('SELECT line AS t FROM learned').all()];
  expect(JSON.stringify(rows)).not.toContain('回话先给结论');
});

// 一条口味能走到的几种处境：生效、主人否决过、收回观察、收回后又生效（版本不止一行）。
const HISTORIES = ['active', 'vetoed', 'back', 'again'] as const;

test('忘掉只收走那一条口味和那几句话的摘录，别的口味原样留着', () => {
  const n = everyOne(product(HISTORIES, [false, true]), ([history, named]) => {
    const f = forgetRig(); let sig = 0;
    const make = (rule: string, word: string) => {
      const said = [1, 2, 3].map((i) => f.heard(`第${i}次提到${word}`).event_id);
      const evidence = said.map((eventId, i) => {
        const at = new Date(Date.now() - 60_000).toISOString();
        const signalId = signal(f.ledger, { targetKind: 'reply', targetId: eventId, signal: 'correct', detail: `摘录${word}那句${i}`, at });
        return { episodeId: `${word}${i}`, signalId, quote: '短一点', at, eventId };
      });
      sig = evidence[0]?.signalId ?? sig;
      return { id: proposeTaste(f.ledger, { domain: 'communication', rule, evidence }), said };
    };
    // 规则是模型转述，可能带着要忘的词，也可能一个字都对不上。
    const gone = make(named ? '回话别提暗号甲' : '回话先给结论', '暗号甲');
    const kept = make('改完先跑测试', '暗号乙');
    if (history === 'vetoed') vetoTaste(f.ledger, gone.id);
    if (history === 'back' || history === 'again') addCounter(f.ledger, gone.id, [{ episodeId: 'no', signalId: sig + 100, at: new Date().toISOString() }]);
    if (history === 'again') addEvidence(f.ledger, gone.id, [1, 2, 3].map((i) => ({ episodeId: `new${i}`, signalId: sig + 200 + i, quote: '短', at: new Date(Date.now() + 60_000).toISOString(), eventId: null })));
    signal(f.ledger, { targetKind: 'reply', targetId: gone.said[0] as string, signal: 'praise', detail: 'button' });
    const lines = () => f.ledger.db.prepare('SELECT line FROM learned ORDER BY id').pluck().all() as string[];
    saveRun(f.ledger, { job: 'taste', day: '2026-12-02', startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), result: { status: 'ok', changes: 2, lines: lines() } });
    const copies = (id: string) => ({
      versions: f.ledger.db.prepare('SELECT body,state FROM versions WHERE artifact=?').all(`taste:${id}`),
      learned: f.ledger.db.prepare('SELECT line FROM learned WHERE artifact=?').all(`taste:${id}`),
    });
    const before = copies(kept.id);
    expect(before.versions.length).toBeGreaterThan(0);
    expect(copies(gone.id).learned.length).toBeGreaterThan(0);

    f.forget(['暗号甲']);

    expect(listTaste(f.ledger).map((r) => r.id)).toEqual([kept.id]);
    expect(copies(gone.id)).toEqual({ versions: [], learned: [] });
    expect(copies(kept.id)).toEqual(before);
    const report = f.ledger.db.prepare("SELECT report FROM dream_runs WHERE job='taste'").pluck().get() as string;
    expect(report).toContain('改完先跑测试');
    expect(report).not.toContain('回话');
    const details = f.ledger.db.prepare('SELECT detail FROM feedback WHERE detail IS NOT NULL').pluck().all() as string[];
    expect(details.filter((d) => d.includes('摘录暗号甲'))).toEqual([]);
    expect(details.filter((d) => d.includes('摘录暗号乙'))).toHaveLength(3);
    expect(details).toContain('button');
  });
  expect(n).toBe(8);
}, 180_000);
