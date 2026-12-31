import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { expect, it } from 'vitest';
import { platform } from '../../src/platform/index.ts';
import { slashed } from '../../src/platform/paths.ts';
import { installFloorShims } from '../../src/workers/floor-shims.ts';
import { fakeCommand } from '../helpers.ts';

it('shell.find 在给的目录里找得到命令，给绝对路径也认，没有的回 undefined', () => {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-find-'));
  const file = fakeCommand(dir, 'yuan-fake', 'echo 找到了');
  expect(platform.shell.find('yuan-fake', [dir])).toBe(file);
  expect(platform.shell.find(file, [])).toBe(file);
  expect(platform.shell.find('yuan-none', [dir])).toBeUndefined();
  expect(platform.proc.runSync(file, [], {}).stdout.trim()).toBe('找到了');
});

it('装了垫片以后从 bash 里敲：git push 被拦并记一行，git status 放行', () => {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-shim-'));
  const repo = join(dir, 'repo'); execFileSync('git', ['init', '-q', repo]);
  const shims = installFloorShims(dir); const log = join(dir, 'floor.log'); writeFileSync(log, '');
  const env = platform.shell.env({ ...process.env, PATH: process.env.PATH?.split(delimiter).filter(Boolean).join(delimiter), YUAN_FLOOR_LOG: log });
  // 照工人那样先 source 垫片的 env 文件。
  const run = (command: string) => spawnSync(platform.shell.bash(), ['-c', `. '${slashed(shims.envFile)}'; ${command}`], { cwd: repo, env, encoding: 'utf8' });
  const status = run('git status');
  expect(status.status, status.stderr).toBe(0);
  expect(readFileSync(log, 'utf8')).toBe('');
  const push = run('git push origin main');
  expect(push.status).toBe(1);
  expect(push.stderr).toContain('推送由元执行');
  expect(readFileSync(log, 'utf8')).toBe('push\tgit push origin main\n');
});
