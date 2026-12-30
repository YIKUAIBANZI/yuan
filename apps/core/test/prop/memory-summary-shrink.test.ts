import type { ArchiveEvent } from '@yuan/shared';
import { expect, test } from 'vitest';
import { estimateTokens } from '../../src/memory/inject.ts';
import { compact, SUMMARY_CAP } from '../../src/memory/summary.ts';
import { forAll, type Draw } from './kit.ts';

const at = new Date(Date.UTC(2026, 0, 1)).toISOString();
const fold: ArchiveEvent[] = [{ event_id: 'evt-1', device_id: 'mac', device_seq: 1, thread_id: 'thr-main', parent_event_id: null, occurred_at: at, recorded_at: at, text: '〔要折的原话〕', type: 'user_message', actor: 'banz' }];
// 长度一半贴着上限两边取，专门踩边界。
const summary = (d: Draw) => {
  const tokens = d.bool() ? d.int(SUMMARY_CAP - 3, SUMMARY_CAP + 3) : d.int(1, SUMMARY_CAP * 3);
  return d.bool() ? '长'.repeat(tokens) : `${'长'.repeat(tokens - 1)}word`;
};

test('摘要超长就带着实际长度和低于上限的目标再删一次，最多调两次模型', async () => {
  let over = 0; let under = 0; let stillOver = 0;
  await forAll((d) => ({ first: summary(d), second: summary(d), prior: d.pick(['', '旧摘要']) }), async ({ first, second, prior }) => {
    const prompts: string[] = [];
    const outs = [first, second, '不该有第三次'];
    const result = await compact({ prior, fold, complete: async (_s, p) => { prompts.push(p); return outs[prompts.length - 1] ?? ''; } });
    const size = estimateTokens(first);
    if (size <= SUMMARY_CAP) { under++; expect(prompts).toHaveLength(1); expect(result).toBe(first); return; }
    over++;
    if (estimateTokens(second) > SUMMARY_CAP) stillOver++;
    expect(prompts).toHaveLength(2);
    expect(result).toBe(second);
    const [rules, body] = (prompts[1] as string).split('【摘要】\n');
    expect(body).toBe(first);
    expect(rules).not.toContain('〔要折的原话〕');
    const numbers = (rules?.match(/\d+/g) ?? []).map(Number);
    expect(numbers).toContain(size);
    expect(numbers.filter((n) => n > 1000 && n < SUMMARY_CAP), '没有给出比上限低的目标').not.toHaveLength(0);
  }, { runs: 120 });
  expect(over).toBeGreaterThan(30);
  expect(under).toBeGreaterThan(30);
  expect(stillOver).toBeGreaterThan(10);
});
