import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, expect, it } from 'vitest';
import { MemoryConflict, MemoryWriter } from '../src/memory/writer.ts';

let dataDir: string; let writer: MemoryWriter;
const git = (...args: string[]) => execFileSync('git', ['-C', join(dataDir, 'memory'), ...args], {
  encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: process.env.PATH, HOME: dataDir, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
});
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'yuan-revert-'));
  writer = new MemoryWriter({ dataDir, deviceId: 'mac', timezone: 'Asia/Shanghai' });
  writer.ensureMemoryRepo();
});

function consolidated(text = '默认中文') {
  const before = writer.readMemory('preferences.md');
  const u = writer.user(text);
  const run = { id: `run-${u.event_id}`, device_id: 'mac', day: '2026-11-20', variant: 'purpose' as const, model: 'm', from_seq: 1, to_seq: 1, event_ids: [u.event_id], started_at: '2026-11-20T00:00:00Z', finished_at: '2026-11-20T00:01:00Z' };
  const { commit } = writer.applyMemoryBatch([{ file: 'preferences.md', baseHash: before.hash, ops: [{ type: 'add', section: '偏好', status: 'stated', text, src: [u.event_id], at: '2026-11-20' }] }], { by: 'yuan', message: 'consolidate: purpose 2026-11-20', srcEventIds: [u.event_id], run });
  return { before, commit };
}

it('撤整理：记忆回到整理前，多一个新提交，原提交还在历史里，撤销提交不算整理', () => {
  const { before, commit } = consolidated();
  const count = Number(git('rev-list', '--count', 'HEAD'));
  const reverted = writer.revertConsolidation(commit);
  expect(writer.readMemory('preferences.md').text).toBe(before.text);
  expect(Number(git('rev-list', '--count', 'HEAD'))).toBe(count + 1);
  expect(git('rev-parse', 'HEAD').trim()).toBe(reverted.commit);
  expect(git('log', '--format=%H').split('\n')).toContain(commit);
  expect(writer.consolidationCommits().map((c) => c.commit)).toEqual([commit]);
  expect(git('status', '--porcelain')).toBe('');
});

it('整理之后同一处又被手改过：撤不了，抛冲突，工作区干净，文件还是手改后的', () => {
  const { commit } = consolidated();
  const file = join(dataDir, 'memory/preferences.md');
  writeFileSync(file, readFileSync(file, 'utf8').replace('默认中文', '默认繁体中文'));
  writer.commitHumanEdits();
  expect(() => writer.revertConsolidation(commit)).toThrow(MemoryConflict);
  expect(git('status', '--porcelain')).toBe('');
  expect(readFileSync(file, 'utf8')).toContain('默认繁体中文');
});

it('不是整理提交的哈希：抛错', () => {
  consolidated();
  expect(() => writer.revertConsolidation(git('rev-parse', 'HEAD~1').trim())).toThrow();
});
