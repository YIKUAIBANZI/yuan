import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, test } from 'vitest';
import type { ArchiveEvent } from '@yuan/shared';
import { Ledger } from '../../src/ledger/db.ts';
import { Tickets } from '../../src/ledger/tickets.ts';
import { shortCode } from '../../src/ledger/inbox.ts';
import { listThreads } from '../../src/ledger/threads.ts';
import { zonedTimestamp } from '../../src/memory/archive.ts';
import { FinalWorkerMessage, looksLikeUnmarkedQuestion } from '../../src/workers/question.ts';
import { Watchdog } from '../../src/watchdog/watchdog.ts';
import { watchdogSchema } from '../../src/config.ts';
import { waitFor } from '../helpers.ts';
import { rig } from './ledger-rig.ts';
import { everyOne, forAll, type Draw } from './kit.ts';

const cleanups: (() => void)[] = [];
afterEach(() => { for (const c of cleanups.splice(0).reverse()) c(); });
function ledger() {
  const d = mkdtempSync(join(tmpdir(), 'yuan-prop-ledger-')); const l = new Ledger(d);
  cleanups.push(() => { l.close(); rmSync(d, { recursive: true, force: true }); });
  return { d, l };
}

test('巡检读取每次新故障，主人都看到一张开着的卡', () => {
  const { l } = ledger();
  let failures = 0;
  const broken = { db: new Proxy(l.db, { get: (db, key) => {
    if (key === 'prepare') return (sql: string) => { if (sql.startsWith("SELECT * FROM assignments WHERE status='running'")) { failures++; throw new Error('读不了'); } return db.prepare(sql); };
    const value: unknown = Reflect.get(db, key); return typeof value === 'function' ? value.bind(db) : value;
  } }) } as unknown as Ledger;
  const watchdog = new Watchdog({ ledger: broken, config: watchdogSchema.parse({}), log: () => {} });
  const open = () => l.db.prepare("SELECT id FROM inbox_items WHERE status='open'").all().length;
  watchdog.runOnce();
  expect(open()).toBe(1);
  l.db.exec("UPDATE inbox_items SET status='resolved'");
  watchdog.runOnce();
  expect(failures).toBe(2);
  expect(open()).toBe(1);
});

const PIECES = ['```', '````', '\r\n', '\n', '?', '？', ' ', '*', ')', 'code', 'x'.repeat(300), 'YUAN_QUESTION:'] as const;
const chunked = (d: Draw) => ({ parts: d.list((x) => x.text(PIECES, 8), 1, 5) });
const streamed = (parts: string[]) => { const m = new FinalWorkerMessage(); for (const p of parts) m.append(p); return m.hasUnmarkedQuestion(); };

test('逐块判提问的结果和切块方式无关', async () => {
  let multi = 0;
  await forAll(chunked, ({ parts }) => { if (parts.filter(Boolean).length > 1) multi++; expect(streamed(parts)).toBe(streamed([parts.join('')])); }, { runs: 500 });
  expect(multi).toBeGreaterThan(200);
});

test('逐块判提问和整段判提问结论一致', async () => {
  const text = '```\r\ncode?\r\n```\r\nDone.';
  expect([streamed([text]), looksLikeUnmarkedQuestion(text)]).toEqual([false, false]);
});

test('问号后面跟很长的空白时逐块判提问不漏', () => {
  const text = `要继续吗？${' '.repeat(300)}`;
  expect([streamed([text]), looksLikeUnmarkedQuestion(text)]).toEqual([true, true]);
});

test('收尾整个回滚时，没落账的事件不推给看板；收得了尾的照推', async () => {
  for (const broken of [true, false]) {
    const r = rig();
    await r.startWorker();
    if (broken) r.f.ledger.db.exec("CREATE TEMP TRIGGER boom BEFORE INSERT ON inbound WHEN NEW.source='worker' BEGIN SELECT RAISE(ABORT,'写汇报失败'); END");
    r.rounds[0]?.end();
    await waitFor(() => r.rows(broken ? "SELECT id FROM inbox_items WHERE id LIKE 'worker-finish:%'" : "SELECT id FROM worker_events WHERE kind='stop'").length === 1);
    const pushed = r.f.events.flatMap((e) => e.type === 'worker.event' ? [e.data] : []);
    expect(pushed.map((e) => e.kind)).toContain('init_verified');
    expect(pushed.some((e) => e.kind === 'stop')).toBe(!broken);
    expect(pushed.filter((e) => r.rows('SELECT 1 FROM worker_events WHERE id=? AND kind=?', e.id, e.kind).length === 0).map((e) => e.kind)).toEqual([]);
  }
});

test('线索列表按真实时刻从新到旧排', async () => {
  const { l } = ledger();
  const base = Date.parse('2026-12-29T00:00:00.000Z');
  const gen = (d: Draw) => d.list((x) => ({ minutes: x.int(0, 2000), zoned: x.bool() }), 2, 6);
  await forAll(gen, (threads) => {
    l.db.exec('DELETE FROM threads');
    const at = new Map<string, number>(); const messages: ArchiveEvent[] = [];
    threads.forEach(({ minutes, zoned }, i) => {
      const id = `thr-${i}`; const when = new Date(base + minutes * 60_000); at.set(id, when.getTime());
      // 派活写的是 UTC，说过话的线索用流水里的本地时刻。
      l.db.prepare('INSERT INTO threads (id,title,status,updated_at) VALUES (?,?,?,?)').run(id, id, 'open', when.toISOString());
      if (zoned) messages.push({ type: 'user_message', thread_id: id, event_id: id, text: 't', recorded_at: zonedTimestamp(when, 'Asia/Shanghai') } as unknown as ArchiveEvent);
    });
    const times = listThreads(l, messages).map((t) => at.get(t.id) as number);
    expect(times).toEqual([...times].sort((a, b) => b - a));
  });
});

test('线索列表：相差一秒以上的两条，带毫秒的 UTC 和到秒的本地时刻混着也按先后排', async () => {
  const { l } = ledger();
  const base = Date.parse('2026-12-29T00:00:00.000Z');
  await forAll((d) => d.list((x) => ({ seconds: x.int(0, 5), ms: x.int(0, 999), zoned: x.bool() }), 2, 6), (threads) => {
    l.db.exec('DELETE FROM threads');
    const at = new Map<string, number>(); const messages: ArchiveEvent[] = [];
    threads.forEach(({ seconds, ms, zoned }, i) => {
      const id = `thr-${i}`; const when = new Date(base + seconds * 1000 + ms); at.set(id, base + seconds * 1000);
      l.db.prepare('INSERT INTO threads (id,title,status,updated_at) VALUES (?,?,?,?)').run(id, id, 'open', when.toISOString());
      if (zoned) messages.push({ type: 'user_message', thread_id: id, event_id: id, text: 't', recorded_at: zonedTimestamp(when, 'Asia/Shanghai') } as unknown as ArchiveEvent);
    });
    const times = listThreads(l, messages).map((t) => at.get(t.id) as number);
    expect(times).toEqual([...times].sort((a, b) => b - a));
  });
});

const CODES = [...'ABCDEFGHJKLMNPQRSTUVWXYZ'].flatMap((c) => [...'23456789'].map((n) => c + n));

test('只剩一个空短码时一定拿到它', () => {
  const { d, l } = ledger();
  const ticket = new Tickets(l).dispatch('o', { title: 't', goal: 'g', repo: d, worker: 'w', threadId: 'thr-main', nodeId: 'mac', completion: [] });
  for (const code of CODES) l.db.prepare("INSERT INTO approvals(id,ticket_id,action,detail,status,short_code) VALUES(?,?,'worker_permission','{}','pending',?)").run(code, ticket.id, code);
  const set = l.db.prepare('UPDATE approvals SET status=? WHERE id=?');
  expect(everyOne(CODES, (code) => { set.run('denied', code); expect(shortCode(l)).toBe(code); set.run('pending', code); })).toBe(192);
});

test('短码用光时报错返回，不会卡住进程', () => {
  const { d } = ledger();
  const child = join(d, 'full.ts');
  // 占用情况用桩回答「都占着」，和真有 192 张在等是同一个返回。
  writeFileSync(child, `import { shortCode } from ${JSON.stringify(fileURLToPath(new URL('../../src/ledger/inbox.ts', import.meta.url)))};
let asked = 0;
process.stdout.write('进来了');
shortCode({ db: { prepare: () => ({ get: () => { asked++; return 1; } }) } } as never);
`);
  const result = spawnSync(process.execPath, ['--no-warnings', child], { timeout: 2000, encoding: 'utf8' });
  expect(result.stdout).toBe('进来了');
  expect((result.error as NodeJS.ErrnoException | undefined)?.code).toBeUndefined();
});
