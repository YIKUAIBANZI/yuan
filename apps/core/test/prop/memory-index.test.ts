import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { MemoryWriter } from '../../src/memory/writer.ts';
import { everyOne, product } from './kit.ts';
import { SLOW } from '../slow.ts';

vi.setConfig({ testTimeout: 30000 * SLOW });
const RESIDENT = ['profile.md', 'preferences.md'];

test('记忆根目录里每个记忆文件，在目录里都恰好有一行带描述', () => {
  let added = 0;
  // 新目录的差别只在主人事先放了哪几个常驻文件，四种全列。
  const n = everyOne(product([false, true], [false, true]), (has) => {
    const dataDir = mkdtempSync(join(tmpdir(), 'yuan-prop-index-'));
    const dir = join(dataDir, 'memory');
    mkdirSync(dir);
    for (const file of RESIDENT.filter((_, i) => has[i])) writeFileSync(join(dir, file), '主人自己先放的\n');
    const writer = new MemoryWriter({ dataDir, deviceId: 'mac', timezone: 'Asia/Shanghai' });
    writer.ensureMemoryRepo();
    const listed = () => {
      const files = readdirSync(dir).filter((f) => f.endsWith('.md') && f !== 'MEMORY.md');
      const rows = writer.readMemory('MEMORY.md').text.split('\n').flatMap((l) => /^- (\S+\.md) — \S/.exec(l)?.[1] ?? []);
      expect(rows.sort()).toEqual(files.sort());
      expect(files).toEqual(expect.arrayContaining(RESIDENT));
    };
    listed();
    // 之后新建的文件也得进目录，重写已有的不能添第二行。
    for (const [i, file] of ['health.md', 'profile.md', 'health.md'].entries()) {
      if (!readdirSync(dir).includes(file)) added++;
      writer.replaceMemory(file, writer.readMemory(file).hash, `第 ${i} 次写\n`);
      listed();
    }
  });
  expect(n).toBe(4);
  expect(added).toBe(4);
});
