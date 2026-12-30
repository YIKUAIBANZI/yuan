// 在另一套外部条件下把现成的测试再跑一遍：条件由调用方给的环境变量决定。
import { execFile } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const root = join(import.meta.dirname, '../../../..');

export function preload(code: string): string {
  const file = join(mkdtempSync(join(tmpdir(), 'yuan-preload-')), 'preload.mjs');
  writeFileSync(file, code);
  return `--import ${pathToFileURL(file).href}`;
}

export async function runAgain(args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  const run = promisify(execFile)(process.execPath, [join(root, 'node_modules/vitest/vitest.mjs'), 'run', ...args, '--no-color', '--maxWorkers=1', '--retry=0'],
    { cwd: root, timeout: 60_000, maxBuffer: 1 << 24, env: { ...process.env, ...env } });
  return run.then((r) => r.stdout, (e: { stdout: string; stderr: string }) => `FAILED\n${e.stdout}\n${e.stderr}`);
}
