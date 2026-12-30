import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { refreshDeps, restartCore } from '../../src/restart.ts';
import { everyOne, product } from './kit.ts';

const dir = mkdtempSync(join(tmpdir(), 'yuan-prop-deps-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => vi.unstubAllEnvs());

it('依赖要装而没装成时，重启不去停正在跑的元', async () => {
  // 假 pnpm：按给定方式结束；missing 是机器上根本没有 pnpm。
  const installs = { ok: 'exit 0', fails: 'echo ERR >&2; exit 1', crashes: 'exit 134', killed: 'kill -9 $$', missing: null };
  const locks = ['none', 'same', 'absent', 'differs'] as const;
  const cases = [...product(locks, Object.keys(installs) as (keyof typeof installs)[])];
  const results: { key: string; stops: number; want: number }[] = [];
  let n = 0;
  for (const [lock, install] of cases) {
    const root = join(dir, String(n++)); const bin = join(root, 'bin');
    mkdirSync(join(root, 'node_modules/.pnpm'), { recursive: true }); mkdirSync(bin);
    if (lock !== 'none') writeFileSync(join(root, 'pnpm-lock.yaml'), 'a');
    if (lock === 'same' || lock === 'differs') writeFileSync(join(root, 'node_modules/.pnpm/lock.yaml'), lock === 'same' ? 'a' : 'b');
    const script = installs[install];
    if (script !== null) { writeFileSync(join(bin, 'pnpm'), `#!/bin/sh\n${script}\n`); chmodSync(join(bin, 'pnpm'), 0o755); }
    vi.stubEnv('PATH', bin);
    let stops = 0;
    await restartCore({ dataDir: root, home: root, uid: 1, label: 'x', run: () => ({ status: 1, stdout: '' }), env: {}, web: () => null,
      deps: () => refreshDeps(root), stop: async () => { stops++; return { exitCode: 0, text: '元已停止' }; } });
    const needed = lock === 'absent' || lock === 'differs';
    results.push({ key: `${lock}/${install}`, stops, want: needed && install !== 'ok' ? 0 : 1 });
  }
  expect(everyOne(results, (r) => { expect(r.stops).toBe(r.want); })).toBe(20);
  expect(results.filter((r) => r.want === 0)).toHaveLength(8);
});
