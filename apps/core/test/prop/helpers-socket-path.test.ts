import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { shortTmp } from '../helpers.ts';
import { forAll } from './kit.ts';
import { platform } from '../../src/platform/index.ts';

// macOS 的 sun_path 是 104 字节，含结尾的零。
const LIMIT = 103;
const listen = (path: string) => new Promise<void>((ok, bad) => { const s = createServer(); s.once('error', bad); s.listen(path, () => s.close(() => ok())); });

it.skipIf(platform.info.os === 'windows')('临时目录多深，测试建 socket 的路径都放得下、监听得上', async () => {
  const before = process.env.TMPDIR;
  const base = mkdtempSync(join(tmpdir(), 'yuan-prop-sock-'));
  let deep = 0;
  try {
    await forAll((d) => ({ names: d.list(() => d.text(['a', '长', '-', 'x'.repeat(20)], 4) || 'n', 0, 6), sock: d.pick(['tools.sock', 'llm.sock', 'codex-ipc.sock']) }), async ({ names, sock }) => {
      const long = join(base, ...names);
      mkdirSync(long, { recursive: true });
      process.env.TMPDIR = long;
      if (Buffer.byteLength(join(long, 'yuan-t-XXXXXX', sock)) > LIMIT) deep++;
      const dir = shortTmp();
      try {
        expect(Buffer.byteLength(join(dir, sock))).toBeLessThanOrEqual(LIMIT);
        await listen(join(dir, sock));
      } finally { rmSync(dir, { recursive: true, force: true }); }
    }, { runs: 120 });
    expect(deep).toBeGreaterThan(30);
  } finally {
    if (before === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = before;
    rmSync(base, { recursive: true, force: true });
  }
});
