import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { logAttempt } from '../src/log.ts';
it('日志按时区分日并按 pi-ai 公式记录 token，只接受白名单字段', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-log-'));
  try {
    logAttempt(dataDir, 'Asia/Shanghai', { turn_id: 'turn-1', provider: 'local', model: 'm', attempt: 1,
      usage: { input: 168, cacheRead: 1408, cacheWrite: 10, output: 2 }, ttft_ms: 3, duration_ms: 10, stop_reason: 'stop' }, new Date('2026-01-01T17:00:00Z'));
    expect(JSON.parse(readFileSync(join(dataDir, 'logs/core-2026-01-02.log'), 'utf8'))).toEqual({
      turn_id: 'turn-1', provider: 'local', model: 'm', attempt: 1, input_tokens: 1586, cache_hit_tokens: 1408, cache_miss_tokens: 168, output_tokens: 2,
      ttft_ms: 3, duration_ms: 10, stop_reason: 'stop',
    });
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});
