import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { computeForgetScope } from '../../src/memory/forget.ts';
import { createBackup } from '../../src/ops/backup.ts';
import { forgetRig } from './memory-forget-rig.ts';
import { SLOW } from '../slow.ts';

vi.setConfig({ testTimeout: 30000 * SLOW });
test('删快照删到一半留下的目录，下次忘掉选得中或下次备份清得掉', () => {
  const f = forgetRig();
  f.writer.editMemory('profile.md', () => [{ type: 'add', section: '档案', status: 'proposed', text: '暗号甲的事', src: [f.heard('记一下').event_id], at: '2026-11-07' }], { by: 'yuan', message: 'm', srcEventIds: [] });
  // 真删时先改名再删整个目录；进程死在两步之间就是这个样子。
  const left = join(f.dataDir, 'backups', '.forget-abcdef012345'); mkdirSync(left, { recursive: true });
  execFileSync('git', ['-C', join(f.dataDir, 'memory'), 'bundle', 'create', join(left, 'memory.bundle'), '--all'], { stdio: 'pipe' });
  const inScope = computeForgetScope(f.dataDir, f.ledger, ['暗号甲'], null).backups.some(b => b.file.includes('.forget-'));
  createBackup({ dataDir: f.dataDir, timezone: f.config.timezone, reason: 'manual', db: f.ledger.db });
  expect({ inScope, cleaned: !existsSync(left) }).not.toEqual({ inScope: false, cleaned: false });
});
