import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, test } from 'vitest';
import { Ledger } from '../../src/ledger/db.ts';
import { applyJot, type JotWrite } from '../../src/recents/jot.ts';
import { recordMention, reportBlock } from '../../src/recents/review.ts';
import { everyOne } from './kit.ts';

const TZ = 'Asia/Shanghai';
const now = new Date('2026-12-02T08:00:00+08:00');
const later = new Date('2026-12-02T08:00:30+08:00');
const ledger = new Ledger(mkdtempSync(join(tmpdir(), 'yuan-prop-mention-')));
afterAll(() => ledger.close());
const jot = (a: JotWrite, at = now) => applyJot(ledger, a, { srcEventIds: [], timezone: TZ, now: at, manual: true }) as { id: string };

/** 晨报开轮看到的那件和回复发出后记成问过的那件。between 是元生成回复期间发生的事。 */
function morning(between: (a: string) => void) {
  ledger.db.exec('SAVEPOINT one');
  try {
    const a = jot({ op: 'add', text: '交房租', kind: 'todo', due_on: '2026-12-01' }).id;
    jot({ op: 'add', text: '回客户邮件', kind: 'todo', due_on: '2026-12-02' });
    const shown = /"goal":"([^"]+)"/.exec(reportBlock(ledger, TZ, now, 'morning'))?.[1];
    between(a);
    recordMention(ledger, TZ, later);
    const marked = (ledger.db.prepare('SELECT text FROM recents WHERE mentions>0').all() as { text: string }[]).map((r) => r.text);
    return { shown, marked };
  } finally { ledger.db.exec('ROLLBACK TO one'); ledger.db.exec('RELEASE one'); }
}

test('生成回复期间没有别的改动时，记成问过的就是展示的那件', () => {
  expect(morning(() => {})).toEqual({ shown: '交房租', marked: ['交房租'] });
});

test.fails('生成回复期间近期的事被改过，记成问过的也只能是展示的那件', () => {
  const between: Record<string, (a: string) => void> = {
    办完: (id) => jot({ op: 'close', id, how: 'done' }, later),
    不要了: (id) => jot({ op: 'close', id, how: 'dropped' }, later),
    暂停: (id) => jot({ op: 'update', id, paused: true }, later),
    改到明天再问: (id) => jot({ op: 'update', id, review_on: '2026-12-03' }, later),
    插进更早的一件: () => jot({ op: 'add', text: '续签证', kind: 'todo', due_on: '2026-11-20' }, later),
  };
  const n = everyOne(Object.entries(between), ([, change]) => {
    const { shown, marked } = morning(change);
    expect(shown).toBe('交房租');
    expect(marked.filter((t) => t !== shown)).toEqual([]);
  });
  expect(n).toBe(5);
});
