import { mkdtempSync, readFileSync, readdirSync, unlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { archiveView, readArchive, readArchiveLines } from '../../src/memory/archive.ts';
import { MemoryWriter } from '../../src/memory/writer.ts';
import { forAll } from './kit.ts';
import { platform } from '../../src/platform/index.ts';

const reads: string[] = [];
let watching = false;
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  const readFileSync = ((...args: Parameters<typeof fs.readFileSync>) => { if (watching) reads.push(String(args[0])); return fs.readFileSync(...args); }) as typeof fs.readFileSync;
  return { ...fs, readFileSync, default: { ...fs, readFileSync } };
});

const STEPS = ['mac', 'mac', 'pc', 'day', 'drop-line', 'drop-file', 'mangle', 'mangle', 'read', 'read', 'read'] as const;
type Line = { event_id: string; device_id: string; device_seq: number };

test('追加、改写、删文件、改返回的数组之后，读到的等于整盘重解，没动过的文件不重读', async () => {
  const hit = { quiet: 0, mangle: 0, 'drop-line': 0, 'drop-file': 0, partial: 0 };
  await forAll(d => d.list(x => ({ step: x.pick(STEPS), at: x.int(0, 9), how: x.int(0, 3) }), 4, 24), steps => {
    const dir = mkdtempSync(join(tmpdir(), 'yuan-prop-cache-'));
    let day = 1;
    const make = (deviceId: string) => new MemoryWriter({ dataDir: dir, deviceId, timezone: 'UTC', now: () => new Date(Date.UTC(2026, 10, day, 4)) });
    const writers = { mac: make('mac'), pc: make('pc') };
    const root = join(dir, 'archive');
    const files = () => existsSync(root) ? readdirSync(root, { recursive: true, encoding: 'utf8' }).filter(f => f.endsWith('.jsonl')).map(f => join(root, f)).sort() : [];
    const dirty = new Set<string>(); let n = 0;
    const disk = (device?: string) => files().flatMap(f => readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as Line))
      .filter(e => !device || e.device_id === device).sort((a, b) => a.device_seq - b.device_seq);
    const check = (how: number) => {
      const device = how === 0 ? undefined : how === 1 ? 'pc' : 'mac';
      const expected = disk(device);
      reads.length = 0; watching = true;
      const got = how === 2 ? readArchive(dir, 'mac') : how === 3 ? [...archiveView(dir, 'mac').events] : readArchiveLines(dir, device);
      watching = false;
      expect(got).toEqual(expected);
      expect(reads.filter(f => !dirty.has(f)), '重读了没动过的文件').toEqual([]);
      expect(new Set(reads).size).toBe(reads.length);
      if (!reads.length && files().length) hit.quiet++;
      if (reads.length && reads.length < files().length) hit.partial++;
      for (const f of reads) dirty.delete(f);
      return got;
    };
    for (const { step, at, how } of steps) {
      const all = files(); const file = all[at % Math.max(1, all.length)];
      if (step === 'mac' || step === 'pc') { const before = new Set(files()); const out = writers[step].user(`话${n++}`); for (const f of files()) if (!before.has(f) || readFileSync(f, 'utf8').includes(out.event_id)) dirty.add(f); }
      else if (step === 'day') day++;
      else if (step === 'read') check(how);
      else if (step === 'mangle') {
        const got = check(how) as unknown[]; hit.mangle++;
        if (how === 0) got.reverse(); else if (how === 1) got.splice(0, got.length); else got.push(got[0]);
        check(how);
      } else if (file) {
        hit[step]++;
        if (step === 'drop-file') { unlinkSync(file); dirty.delete(file); }
        else {
          const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
          writeFileSync(`${file}.tmp`, lines.toSpliced(at % lines.length, 1).map(l => `${l}\n`).join(''));
          platform.files.rename(`${file}.tmp`, file); dirty.add(file);
        }
      }
    }
    for (const how of [0, 1, 2, 3]) check(how);
  }, { runs: 40 });
  expect(Math.min(...Object.values(hit))).toBeGreaterThan(10);
});
