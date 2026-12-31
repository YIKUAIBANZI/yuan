import { chmodSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, test } from 'vitest';
import { Ledger } from '../../src/ledger/db.ts';
import { addCounter, addEvidence, listTaste, proposeTaste, vetoTaste, type TasteEvidence } from '../../src/taste/store.ts';
import { activate, live, propose, rollback, syncRelease } from '../../src/versions/index.ts';
import { applySkillVersion, rollbackArtifact } from '../../src/versions/rollback.ts';
import { explore } from './kit.ts';

const dir = mkdtempSync(join(tmpdir(), 'yuan-prop-versions-'));
const ledger = new Ledger(dir);
afterAll(() => ledger.close());

let signal = 0;
const evidence = (ep: number, day: number): TasteEvidence => ({ episodeId: `ep-${ep}`, signalId: ++signal, quote: '话', at: `2026-11-${String(day).padStart(2, '0')}T00:00:00.000Z`, eventId: null });
const first = () => { const r = listTaste(ledger)[0]; if (!r) throw new Error('还没有规则'); return r; };
/** 下一条证据接着已有的事往后数，状态才走得动。 */
const next = () => first().evidence.length + 1;
const newest = () => Math.max(0, ...first().counter.map((c) => Number(c.at.slice(8, 10))));

test('每个对象至多一版在用；生效的口味恰好有一版在用且正文就是那句', () => {
  const p = 'prompt:x';
  syncRelease(ledger, p, '出厂一');
  const ops = {
    提口味: () => { if (listTaste(ledger).length) throw new Error('有了'); proposeTaste(ledger, { domain: 'work', rule: '先跑测试', evidence: [evidence(1, 1)] }); },
    添证据: () => { const n = next(); addEvidence(ledger, first().id, [evidence(n, newest() + 1)]); },
    添两件: () => { const n = next(); addEvidence(ledger, first().id, [evidence(n, newest() + 2), evidence(n + 1, newest() + 2)]); },
    反例: () => { addCounter(ledger, first().id, [{ episodeId: null, signalId: ++signal, at: `2026-11-${String(newest() + 5).padStart(2, '0')}T00:00:00.000Z` }]); },
    否决: () => { if (!vetoTaste(ledger, first().id)) throw new Error('否决过'); },
    发新版: () => { syncRelease(ledger, p, '出厂二'); },
    主人改: () => { activate(ledger, p, propose(ledger, { artifact: p, body: '改过', author: 'owner', reason: '改' }), 'live'); },
    撤回首版: () => { rollback(ledger, p, 1); },
  };
  const rows = () => ledger.db.prepare('SELECT artifact,version,state,body FROM versions ORDER BY artifact,version').all() as { artifact: string; version: number; state: string; body: string }[];
  const key = () => JSON.stringify([
    listTaste(ledger).map((r) => [r.status, r.evidence.length, r.counter.length, newest()]),
    rows().map((r) => [r.artifact.split(':')[0], r.state, r.body]),
  ]);
  const hit = { active: 0, back: 0, vetoed: 0 };
  const seen = explore(ledger.db, {
    ops, key, depth: 5,
    invariant: () => {
      const lives = rows().filter((r) => r.state === 'live').map((r) => r.artifact);
      expect(new Set(lives).size).toBe(lives.length);
      for (const r of listTaste(ledger)) {
        const current = live(ledger, `taste:${r.id}`);
        expect(current?.body ?? null).toBe(r.status === 'active' ? r.rule : null);
        if (r.status === 'active') hit.active++;
        if (r.status === 'candidate' && r.counter.length) hit.back++;
        if (r.status === 'retired') hit.vetoed++;
      }
    },
  });
  expect(seen.states).toBeGreaterThan(100);
  expect(Math.min(hit.active, hit.back, hit.vetoed)).toBeGreaterThan(5);
});

// 靠权限位造写失败。
test.skipIf(process.platform === 'win32')('换版时技能文件写不进去，账本里在用的正文仍和盘上一致', () => {
  const folder = join(dir, 'skills', 'weekly');
  const file = join(folder, 'SKILL.md');
  const version = (body: string) => propose(ledger, { artifact: 'skill:weekly', body, author: 'rsi', reason: '改进' });
  applySkillVersion(ledger, dir, 'weekly', version('第一版'));
  expect(readFileSync(file, 'utf8')).toBe(live(ledger, 'skill:weekly')?.body);
  const second = version('第二版');
  // 换文件靠旁边写好再改名，写不进去指的是这个目录。
  chmodSync(folder, 0o500);
  try {
    expect(() => applySkillVersion(ledger, dir, 'weekly', second)).toThrow('EACCES');
    expect(() => rollbackArtifact(ledger, dir, 'skill:weekly', 1)).toThrow('EACCES');
  } finally { chmodSync(folder, 0o700); }
  expect(readFileSync(file, 'utf8')).toBe('第一版');
  expect(live(ledger, 'skill:weekly')?.body).toBe('第一版');
  applySkillVersion(ledger, dir, 'weekly', second);
  expect(readFileSync(file, 'utf8')).toBe('第二版');
});
