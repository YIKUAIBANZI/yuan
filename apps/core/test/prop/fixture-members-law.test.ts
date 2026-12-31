import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';
import { SLOW } from '../slow.ts';
import { everyOne } from './kit.ts';

const tests = join(import.meta.dirname, '..');

it('测试里在夹具上调的方法和字段，夹具类型上都有', () => {
  // 整个工程过一遍 tsc 要十几秒：只建 M 系列夹具的使用方，只查它们自己的「没有这个成员」。
  const files = readdirSync(tests).filter((f) => f.endsWith('.test.ts') && /from '\.\/(m3|forget|memory|hands|inproc)-fixture\.ts'/.test(readFileSync(join(tests, f), 'utf8'))).map((f) => join(tests, f));
  const config = ts.getParsedCommandLineOfConfigFile(join(tests, '../tsconfig.json'), {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} });
  const program = ts.createProgram(files, config?.options ?? {});
  const seen = everyOne(files, (f) => {
    const missing = program.getSemanticDiagnostics(program.getSourceFile(f)).filter((d) => d.code === 2339 || d.code === 2551);
    expect(missing.map((d) => `${f}: ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`)).toEqual([]);
  });
  expect(seen).toBeGreaterThan(20);
  expect(files.some((f) => f.endsWith('m5-faults.test.ts'))).toBe(true);
}, 30_000 * SLOW);
