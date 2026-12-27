import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { Ledger } from '../src/ledger/db.ts';
import { activate, history, live, propose, rollback, syncRelease } from '../src/versions/index.ts';

let dataDir: string;
let ledger: Ledger;
beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), 'yuan-versions-')); ledger = new Ledger(dataDir); });
afterEach(() => { ledger.close(); rmSync(dataDir, { recursive: true, force: true }); });

it('propose → live → rollback，live 回到旧内容，版本号递增', () => {
  const a = 'prompt:brief';
  const v1 = propose(ledger, { artifact: a, body: '甲', author: 'owner', reason: '初稿' });
  activate(ledger, a, v1, 'live');
  const v2 = propose(ledger, { artifact: a, body: '乙', author: 'rsi', reason: '改' });
  activate(ledger, a, v2, 'live');
  expect([v1, v2]).toEqual([1, 2]);
  expect(live(ledger, a)).toEqual({ version: 2, body: '乙' });
  const v3 = rollback(ledger, a, 1);
  expect(v3).toBe(3);
  expect(live(ledger, a)).toEqual({ version: 3, body: '甲' });
  expect(history(ledger, a).map(v => [v.version, v.state])).toEqual([[3, 'live'], [2, 'retired'], [1, 'retired']]);
  expect(history(ledger, a)[0]).toMatchObject({ author: 'owner', reason: '撤 v1' });
});

it('第二个 canary 被拒', () => {
  const a = 'skill:x';
  const v1 = propose(ledger, { artifact: a, body: '1', author: 'yuan', reason: 'r' });
  const v2 = propose(ledger, { artifact: a, body: '2', author: 'yuan', reason: 'r' });
  activate(ledger, a, v1, 'canary');
  expect(() => activate(ledger, a, v2, 'canary')).toThrow();
  expect(history(ledger, a).find(v => v.version === v2)?.state).toBe('proposed');
});

it('syncRelease：首次写 v1 live，文本没变不出新版本', () => {
  syncRelease(ledger, 'prompt:plan', '文本一');
  syncRelease(ledger, 'prompt:plan', '文本一');
  expect(live(ledger, 'prompt:plan')).toEqual({ version: 1, body: '文本一' });
  expect(history(ledger, 'prompt:plan')).toHaveLength(1);
  expect(history(ledger, 'prompt:plan')[0]?.author).toBe('release');
});

it('syncRelease：没人改过就换上新文本', () => {
  syncRelease(ledger, 'prompt:plan', '文本一');
  syncRelease(ledger, 'prompt:plan', '文本二');
  expect(live(ledger, 'prompt:plan')).toEqual({ version: 2, body: '文本二' });
  expect(history(ledger, 'prompt:plan').map(v => v.state)).toEqual(['live', 'retired']);
});

it('syncRelease：live 被 rsi 改过，新文本只出 proposed，重复启动不重复提案', () => {
  const a = 'prompt:brief';
  syncRelease(ledger, a, '文本一');
  activate(ledger, a, propose(ledger, { artifact: a, body: 'rsi 版', author: 'rsi', reason: '改' }), 'live');
  syncRelease(ledger, a, '文本二');
  syncRelease(ledger, a, '文本二');
  expect(live(ledger, a)).toEqual({ version: 2, body: 'rsi 版' });
  const rows = history(ledger, a);
  expect(rows).toHaveLength(3);
  expect(rows[0]).toMatchObject({ body: '文本二', state: 'proposed' });
});
