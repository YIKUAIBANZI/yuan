// 大脑接住了错按原路走时，真原因要进日志，密钥要遮掉。
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { ClaudeCodeBrain } from '../src/agent/brain/claude.ts';
import { noteFailure } from '../src/agent/brain/failure.ts';
import { Ledger } from '../src/ledger/db.ts';
import { fakeCommand } from './helpers.ts';

const dataDir = mkdtempSync(join(tmpdir(), 'yuan-brain-log-'));
const ledger = new Ledger(dataDir);
afterAll(() => { ledger.db.close(); rmSync(dataDir, { recursive: true, force: true }); });
const lines = () => readdirSync(join(dataDir, 'logs')).flatMap((f) => readFileSync(join(dataDir, 'logs', f), 'utf8').split('\n').filter(Boolean)).map((l) => JSON.parse(l) as { type: string; brain?: string; message?: string });

it('后台问一次没回出 JSON：照旧给 null，日志里有是哪家、为什么', async () => {
  const brain = new ClaudeCodeBrain({ dataDir, db: ledger.db, env: { PATH: '/usr/bin:/bin', HOME: dataDir }, bin: [fakeCommand(dataDir, 'false', 'exit 1')] });
  expect(await brain.once({ system: 's', prompt: 'p', model: '', timeoutMs: 5000 })).toBeNull();
  const hit = lines().find((l) => l.type === 'brain_once_failed');
  expect(hit).toMatchObject({ brain: 'claude' });
  expect(hit?.message).toMatch(/JSON/);
});

it('报错里回显的密钥不进日志', () => {
  const key = `sk-ant-api03-${'a1B2'.repeat(12)}`;
  noteFailure(dataDir, 'brain_turn_failed', new Error(`invalid x-api-key ${key}`));
  expect(JSON.stringify(lines())).not.toContain(key);
});
