import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readArchive, readArchiveLines } from '../src/memory/archive.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import { forgetFixture } from './forget-fixture.ts';
import { platform } from '../src/platform/index.ts';
import { SLOW } from './slow.ts';

vi.setConfig({ testTimeout: 30000 * SLOW });
const filterAvailable = spawnSync('git', ['filter-repo', '--version'], { stdio: 'pipe' }).status === 0;
const dirs: string[] = [];
const fresh = () => { const d = mkdtempSync(join(tmpdir(), 'yuan-archive-cache-')); dirs.push(d); return d; };
let dataDir: string;
beforeEach(() => { dataDir = fresh(); });
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const writerAt = (day: string, deviceId = 'mac') => new MemoryWriter({ dataDir, deviceId, timezone: 'UTC', now: () => new Date(`${day}T12:00:00Z`) });
const texts = (dir: string, device = 'mac') => readArchive(dir, device).map(e => e.text);

it('读过之后往当天流水追加，再读能看到新行', () => {
  const w = writerAt('2026-03-01');
  w.user('第一句');
  expect(texts(dataDir)).toEqual(['第一句']);
  w.user('第二句');
  expect(texts(dataDir)).toEqual(['第一句', '第二句']);
});

it('流水文件被原子替换成少一行的内容（forget 的重写方式）：再读看不到被擦掉的话', () => {
  const w = writerAt('2026-03-01');
  w.user('保留的话'); w.user('要忘掉的话');
  const file = join(dataDir, 'archive/2026/03/2026-03-01.mac.jsonl');
  expect(texts(dataDir)).toEqual(['保留的话', '要忘掉的话']);
  // forget 对流水是写临时文件再 rename（writer.ts 的 atomic）；这里照样做，不走完整流程。
  const kept = readFileSync(file, 'utf8').split('\n').filter(l => l && !l.includes('要忘掉的话')).join('\n') + '\n';
  writeFileSync(`${file}.forget-x`, kept);
  platform.files.rename(`${file}.forget-x`, file);
  expect(texts(dataDir)).toEqual(['保留的话']);
  expect(readArchiveLines(dataDir).some(l => JSON.stringify(l).includes('要忘掉的话'))).toBe(false);
});

it.skipIf(!filterAvailable)('走完整 forget 之后，已经读过的流水里不再读出被忘掉的话', async () => {
  const f = forgetFixture(); const { proposal } = await f.propose();
  expect(readArchiveLines(f.dataDir).some(e => JSON.stringify(e).includes('外贸'))).toBe(true);
  expect(f.writer.forgetExecute(f.confirmation(proposal.id, proposal.digest), proposal)).toMatchObject({ ok: true });
  expect(readArchiveLines(f.dataDir).some(e => JSON.stringify(e).includes('外贸'))).toBe(false);
  expect(readArchiveLines(f.dataDir).some(e => JSON.stringify(e).includes('保留这条跑步原话'))).toBe(true);
});

it('某个流水文件被挪走后，再读不含它的内容', () => {
  writerAt('2026-03-01').user('三月的话');
  writerAt('2026-03-02').user('又一天的话');
  expect(texts(dataDir)).toEqual(['三月的话', '又一天的话']);
  const away = fresh();
  platform.files.rename(join(dataDir, 'archive/2026/03/2026-03-01.mac.jsonl'), join(away, 'x.jsonl'));
  expect(texts(dataDir)).toEqual(['又一天的话']);
  rmSync(join(dataDir, 'archive'), { recursive: true });
  expect(readArchiveLines(dataDir)).toEqual([]);
});

it('调用方对返回的数组 push、sort、splice，不影响下一次读到的', () => {
  const w = writerAt('2026-03-01');
  w.user('一'); w.user('二'); w.user('三');
  for (const read of [() => readArchiveLines(dataDir, 'mac'), () => readArchive(dataDir, 'mac')] as (() => unknown[])[]) {
    const before = JSON.stringify(read());
    const got = read();
    got.push({ junk: true }); got.reverse(); got.splice(0, 2);
    expect(JSON.stringify(read())).toBe(before);
  }
});

it('后来出现日期更早的文件：合并顺序和全新目录里同样内容的读取一致', () => {
  writerAt('2026-03-02').user('晚一天');
  writerAt('2026-03-02').user('晚一天二');
  expect(readArchiveLines(dataDir)).toHaveLength(2);
  writerAt('2026-03-01', 'other').user('早一天');
  const cached = readArchiveLines(dataDir).map(e => e.text);
  const clone = fresh();
  cpSync(join(dataDir, 'archive'), join(clone, 'archive'), { recursive: true });
  expect(cached).toEqual(readArchiveLines(clone).map(e => e.text));
  expect(cached).toHaveLength(3);
  expect(cached.slice().sort()).toEqual(['早一天', '晚一天', '晚一天二'].sort());
});
