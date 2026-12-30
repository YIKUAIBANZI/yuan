import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { consumeNonce, issueNonce } from '../../src/http/guard.ts';
import { Ledger } from '../../src/ledger/db.ts';
import { pruneLedger } from '../../src/ledger/retention.ts';
import { explore, forAll } from './kit.ts';

const ledger = new Ledger(mkdtempSync(join(tmpdir(), 'yuan-prop-nonce-')));
afterAll(() => ledger.close());
const { db } = ledger;
for (const id of ['s1', 's2']) db.prepare("INSERT INTO board_sessions (id,token_hash,created_at,expires_at) VALUES (?,?,'2026-01-01','2099-01-01')").run(id, id);
const card = { sessionId: 's1', kind: 'forget', id: 'c1', digest: 'd1' };
const DAY = 86_400_000;

it('确认令牌至多成功一次，且只认签发时的会话、种类、对象和摘要', () => {
  db.exec('CREATE TEMP TABLE wins(n INTEGER, ok INTEGER)');
  const nonces: string[] = [];
  const issued = () => db.prepare('SELECT count(*) AS n FROM card_nonces').get() as { n: number };
  const take = (n: number, change: Partial<Record<keyof typeof card, string | undefined>>) => () => {
    if (n >= issued().n) throw new Error('还没签发');
    const want = { ...card, ...change } as typeof card;
    const got = consumeNonce(db, nonces[n], want);
    if (got) db.prepare('INSERT INTO wins VALUES (?,?)').run(n, +(Object.keys(change).length === 0 || ('digest' in change && change.digest === undefined)));
  };
  const changes = { 原样: {}, 换会话: { sessionId: 's2' }, 换种类: { kind: 'x' }, 换对象: { id: 'c2' }, 换摘要: { digest: 'd2' }, 不给摘要: { digest: undefined } };
  const ops: Record<string, () => void> = {
    签发: () => { const n = issued().n; if (n >= 2) throw new Error('够了'); nonces[n] = issueNonce(db, card); },
    ...Object.fromEntries([0, 1].flatMap((n) => Object.entries(changes).map(([name, c]) => [`${name}${n}`, take(n, c)]))),
  };
  let successes = 0;
  const found = explore(db, {
    ops, depth: 6,
    key: () => JSON.stringify([issued().n, db.prepare('SELECT used_at IS NOT NULL AS u FROM card_nonces ORDER BY rowid').all(), db.prepare('SELECT n,ok FROM wins ORDER BY n').all()]),
    invariant: () => {
      const wins = db.prepare('SELECT n,count(*) AS times,min(ok) AS ok FROM wins GROUP BY n').all() as { n: number; times: number; ok: number }[];
      for (const w of wins) { successes++; expect(w).toMatchObject({ times: 1, ok: 1 }); }
    },
  });
  expect(successes).toBeGreaterThan(0);
  expect(found.states).toBe(7);
});

it('清理跑过之前，令牌放多久都还能核销', async () => {
  let late = 0;
  await forAll((d) => d.int(0, 3650), (days) => {
    const nonce = issueNonce(db, card);
    if (days > 30) late++;
    expect(consumeNonce(db, nonce, card, new Date(Date.now() + days * DAY).toISOString())).toBeDefined();
  }, { runs: 100 });
  expect(late).toBeGreaterThan(50);
});

it('每日清理过后，签发满三十天的令牌作废，不满的照用', async () => {
  const seen = { kept: 0, gone: 0 };
  await forAll((d) => d.int(0, 120), (days) => {
    const nonce = issueNonce(db, card);
    pruneLedger(ledger, new Date(Date.now() + days * DAY + (days === 30 ? -60_000 : 0)));
    const ok = consumeNonce(db, nonce, card) !== undefined;
    seen[ok ? 'kept' : 'gone']++;
    expect(ok).toBe(days <= 30);
  }, { runs: 150 });
  expect(seen.kept).toBeGreaterThan(20); expect(seen.gone).toBeGreaterThan(50);
});
