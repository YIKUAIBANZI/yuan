import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { ESLint } from 'eslint';
import { expect, it } from 'vitest';
import { everyOne } from './kit.ts';

const root = join(import.meta.dirname, '../../../..');

it('仓库里过 lint 的每个脚本文件都没有未声明的全局', async () => {
  // 只有不过 TypeScript 的脚本靠 lint 查全局；.ts 由 tsc 管。
  const tracked = execFileSync('git', ['ls-files', '*.js', '*.mjs', '*.cjs'], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean);
  const eslint = new ESLint({ cwd: root });
  const files: string[] = [];
  for (const f of tracked) if (!await eslint.isPathIgnored(f)) files.push(f);
  const results = await eslint.lintFiles(files);
  expect(everyOne(results, (r) => expect(r.messages.filter((m) => m.ruleId === 'no-undef' || m.fatal).map((m) => `${r.filePath}:${m.line} ${m.message}`)).toEqual([]))).toBe(files.length);
  expect(files).toContain('apps/core/test/fakes/fake-eval-cli.mjs');
  expect(files.length).toBeGreaterThan(8);
});
