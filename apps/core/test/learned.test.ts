import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { learn, learnedBlock, markTold, settleLearned, untold, type SettleDeps } from '../src/dream/learned.ts';
import { Ledger } from '../src/ledger/db.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import { listTaste, proposeTaste } from '../src/taste/store.ts';

const HOUR = 3_600_000; const DAY = 24 * HOUR;
const now = new Date('2026-11-20T12:00:00Z');
const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();
let dataDir: string; let ledger: Ledger; let writer: MemoryWriter;
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'yuan-learned-'));
  ledger = new Ledger(dataDir);
  writer = new MemoryWriter({ dataDir, deviceId: 'mac', timezone: 'Asia/Shanghai' });
  writer.ensureMemoryRepo();
});
afterEach(() => { ledger.close(); });
const deps = (): SettleDeps => ({ ledger, dataDir, writer });
const turn = (id: string, status: string) => ledger.db.prepare("INSERT INTO turns (id,via,source,status,started_at) VALUES (?,'web','chat',?,?)").run(id, status, now.toISOString());
const row = (id: number) => ledger.db.prepare('SELECT told_turn,settled_as FROM learned WHERE id=?').get(id) as { told_turn: string | null; settled_as: string | null };

it('学到的新记一行，就在没告诉过的里面', () => {
  const id = learn(ledger, { kind: 'taste_active', artifact: 'taste:x', line: '学到一条口味', action: 'undo', at: ago(HOUR) });
  expect(untold(ledger, { now }).map((l) => l.id)).toEqual([id]);
});

it('带进了一轮但那一轮没说话，仍算没告诉；那一轮回了话就算告诉过', () => {
  const id = learn(ledger, { kind: 'taste_back', artifact: 'taste:x', line: '收回', at: ago(HOUR) });
  turn('t-silent', 'silent'); markTold(ledger, [id], 't-silent');
  expect(untold(ledger, { now }).map((l) => l.id)).toEqual([id]);
  turn('t-replied', 'replied'); markTold(ledger, [id], 't-replied');
  expect(untold(ledger, { now })).toEqual([]);
});

it('olderThanMs 只给更早的；超过 14 天和已了结的不给', () => {
  const fresh = learn(ledger, { kind: 'taste_back', artifact: 'a', line: '刚学的', at: ago(HOUR) });
  const old = learn(ledger, { kind: 'taste_back', artifact: 'b', line: '昨天学的', at: ago(30 * HOUR) });
  learn(ledger, { kind: 'taste_back', artifact: 'c', line: '太久了', at: ago(15 * DAY) });
  const settled = learn(ledger, { kind: 'taste_back', artifact: 'd', line: '了结了', at: ago(30 * HOUR) });
  ledger.db.prepare("UPDATE learned SET settled_at=?,settled_as='reject' WHERE id=?").run(now.toISOString(), settled);
  expect(untold(ledger, { now }).map((l) => l.id).sort()).toEqual([fresh, old].sort());
  expect(untold(ledger, { now, olderThanMs: 20 * HOUR }).map((l) => l.id)).toEqual([old]);
});

it('learnedBlock：没有满 20 小时的 → null；有 → 带 [L<id>] 和那一句，并记在这一轮上', () => {
  learn(ledger, { kind: 'taste_active', artifact: 'a', line: '刚学的一条', action: 'undo', at: ago(2 * HOUR) });
  expect(learnedBlock(ledger, now, 't-1')).toBeNull();
  const id = learn(ledger, { kind: 'taste_active', artifact: 'b', line: '昨天学的一条', action: 'undo', at: ago(25 * HOUR) });
  turn('t-2', 'running');
  const text = learnedBlock(ledger, now, 't-2') ?? '';
  expect(text).toContain(`[L${id}]`);
  expect(text).toContain('昨天学的一条');
  expect(row(id).told_turn).toBe('t-2');
});

it('settleLearned：不存在 404；已了结 409；这种 kind 不支持这个动作 409', () => {
  expect(settleLearned(deps(), 999, 'undo')).toMatchObject({ status: 404 });
  const back = learn(ledger, { kind: 'taste_back', artifact: 'taste:x', line: '收回' });
  expect(settleLearned(deps(), back, 'undo')).toMatchObject({ status: 409 });
  const id = proposeTaste(ledger, { domain: 'work', rule: '规则', evidence: [1, 2, 3].map((n) => ({ episodeId: `ep-${n}`, signalId: n, quote: 'q', at: now.toISOString(), eventId: null })) });
  const active = (ledger.db.prepare("SELECT id FROM learned WHERE kind='taste_active'").get() as { id: number }).id;
  expect(settleLearned(deps(), active, 'undo')).toEqual({ ok: true });
  expect(settleLearned(deps(), active, 'undo')).toMatchObject({ status: 409 });
  expect(listTaste(ledger).find((r) => r.id === id)?.status).toBe('retired');
  expect(row(active).settled_as).toBe('undo');
});

it('撤整理：记忆文件回到整理前，这一行记为已撤', () => {
  const before = writer.readMemory('preferences.md');
  const u = writer.user('默认中文');
  const run = { id: 'run-1', device_id: 'mac', day: '2026-11-20', variant: 'purpose' as const, model: 'm', from_seq: 1, to_seq: 1, event_ids: [u.event_id], started_at: now.toISOString(), finished_at: now.toISOString() };
  const { commit } = writer.applyMemoryBatch([{ file: 'preferences.md', baseHash: before.hash, ops: [{ type: 'add', section: '偏好', status: 'stated', text: '默认中文', src: [u.event_id], at: '2026-11-20' }] }], { by: 'yuan', message: 'consolidate: purpose 2026-11-20', srcEventIds: [u.event_id], run });
  expect(writer.readMemory('preferences.md').text).toContain('默认中文');
  const id = learn(ledger, { kind: 'memory_consolidated', artifact: `memory:${commit}`, line: '整理了记忆：新记 1 条', action: 'undo' });
  expect(settleLearned(deps(), id, 'undo')).toEqual({ ok: true });
  expect(writer.readMemory('preferences.md').text).toBe(before.text);
  expect(row(id).settled_as).toBe('undo');
  expect(execFileSync('git', ['-C', join(dataDir, 'memory'), 'status', '--porcelain'], { encoding: 'utf8' })).toBe('');
});
