import { mkdtempSync, rmSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { forAll } from './kit.ts';
import { runAgain } from './run-again.ts';

const KEYS = ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_AUTHOR_DATE', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_COMMITTER_DATE'];

it('外面带进来的任意 Git 署名变量，测试配置一读就清干净，别的不动', async () => {
  let polluted = 0;
  await forAll((d) => Object.fromEntries(d.list(() => [d.pick(KEYS), d.pick(['', 'outer', 'x@y', 'invalid-date'])] as const, 1, 6)), async (env) => {
    const before = { ...process.env };
    Object.assign(process.env, env, { GIT_DIR_LAW: 'keep' });
    try {
      vi.resetModules();
      await import('../../../../vitest.config.ts');
      for (const key of Object.keys(env)) expect(process.env).not.toHaveProperty(key);
      expect(process.env.GIT_DIR_LAW).toBe('keep');
      polluted++;
    } finally { process.env = before; }
  }, { runs: 30 });
  expect(polluted).toBe(30);
});

it('带着别人的署名和工人的临时目录跑，署名与删除审批的测试结果不变', async () => {
  // 和工人沙盒里一个样子的 TMPDIR。
  const outer = mkdtempSync('/tmp/yuan-law-');
  try {
    const out = await runAgain(['apps/core/test/self-repair.test.ts', 'apps/core/test/runner-approve-via.test.ts', '-t', '合进来|rm report'],
      { TMPDIR: outer, GIT_AUTHOR_NAME: 'outer', GIT_AUTHOR_EMAIL: 'outer@localhost', GIT_COMMITTER_NAME: 'outer', GIT_COMMITTER_EMAIL: 'outer@localhost', GIT_AUTHOR_DATE: 'invalid-date', GIT_COMMITTER_DATE: 'invalid-date' });
    expect(out).toMatch(/Test Files\s+2 passed/);
  } finally { rmSync(outer, { recursive: true, force: true }); }
}, 30_000);
