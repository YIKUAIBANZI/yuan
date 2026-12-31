import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { MemoryWriter } from '../src/memory/writer.ts';
import { platform } from '../src/platform/index.ts';

const trace = vi.hoisted(() => [] as { operation: string; ino: number; directory: boolean }[]);
vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>();
  return { ...actual, fsyncSync: (fd: number) => {
    const stat = actual.fstatSync(fd); trace.push({ operation: 'sync', ino: stat.ino, directory: stat.isDirectory() }); actual.fsyncSync(fd);
  }, closeSync: (fd: number) => {
    const stat = actual.fstatSync(fd); trace.push({ operation: 'close', ino: stat.ino, directory: stat.isDirectory() }); actual.closeSync(fd);
  } };
});
/** 落一句话到跨月的新目录里，回文件路径。 */
function written(check: (dataDir: string, file: string) => void) {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-fsync-')); trace.length = 0;
  try {
    new MemoryWriter({ dataDir, deviceId: 'mac', timezone: 'UTC', now: () => new Date('2026-02-01T00:00:00Z') }).user('先落盘');
    check(dataDir, join(dataDir, 'archive/2026/02/2026-02-01.mac.jsonl'));
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
}
it('新建跨月目录：先持久化文件再 close', () => {
  written((_dataDir, file) => {
    const ino = statSync(file).ino;
    expect(trace.filter((e) => e.ino === ino).map((e) => e.operation)).toEqual(['sync', 'close']);
    expect(readFileSync(file, 'utf8')).toContain('先落盘');
  });
});
// Windows 上目录没有落盘这回事。
it.skipIf(platform.info.os === 'windows')('新建跨月目录：随后同步文件目录及新建目录的父目录', () => {
  written((dataDir) => {
    for (const dir of ['archive/2026/02', 'archive/2026', 'archive', '.']) {
      expect(trace.some((e) => e.operation === 'sync' && e.directory && e.ino === statSync(join(dataDir, dir)).ino)).toBe(true);
    }
  });
});
