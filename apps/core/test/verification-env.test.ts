// 真起 Vitest：覆盖核实器与工人直接跑单测共用的入口，避免只测一个净化函数却漏掉接线。
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { workerEnvironment } from '../src/workers/sandbox.ts';

it.each([false, true])('核实环境的 Git 身份和 /tmp 票目录不改变署名与删除审批的测试结果（污染日期=%s）', async (dates) => {
  const root = mkdtempSync(join(tmpdir(), 'yuan-verification-env-'));
  const cwd = fileURLToPath(new URL('../../../', import.meta.url));
  try {
    const { stdout } = await promisify(execFile)(process.execPath, [join(cwd, 'node_modules/vitest/vitest.mjs'), 'run',
      'apps/core/test/self-repair.test.ts', 'apps/core/test/runner-approve-via.test.ts', '--no-color'], {
      cwd, timeout: 60_000, maxBuffer: 1024 * 1024,
      env: { ...process.env, ...workerEnvironment(root, { name: 'banz', email: 'outer-worker@localhost' }),
        ...(dates && { GIT_AUTHOR_DATE: 'invalid-outer-date', GIT_COMMITTER_DATE: 'invalid-outer-date' }),
        // 子测试建的票目录也留在这一层的可写范围内。
        YUAN_TEST_TICKET_TMP_ROOT: root },
    });
    expect(stdout).toMatch(/Test Files\s+2 passed/);
    expect(stdout).toMatch(/Tests\s+\d+ passed/);
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 70_000);
