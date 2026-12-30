import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { BrainFailure, BrainProvider, BrainTurn, BrainTurnResult } from '../../src/agent/brain/types.ts';
import { zeroUsage } from '../../src/agent/brain/types.ts';
import { acceptInput } from '../../src/agent/input.ts';
import { yuanFixture } from '../agent-helpers.ts';
import { ScriptedBrain } from '../fakes/scripted-brain.ts';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const image = (dir: string) => { const path = join(dir, 'cat.png'); writeFileSync(path, Buffer.from(PNG, 'base64')); return path; };
const WHY = { timeout: /没响应/, rate_limit: /额度/, auth: /登录/, spawn: /起不来/, other: /出错/ } satisfies Record<BrainFailure, RegExp>;

/** 一声不响的那种超时：只有被掐了才收尾。 */
const silent = (): BrainProvider => ({ id: 'codex', detect: async () => ({ ok: true }), health: async () => ({ ok: true }), listModels: async () => [{ id: 'm', label: 'm', efforts: [] }], close: async () => {},
  startTurn: (): BrainTurn => {
    let resolve!: (r: BrainTurnResult) => void; const done = new Promise<BrainTurnResult>((r) => { resolve = r; });
    return { done, steer: () => {}, abort: () => resolve({ status: 'aborted', text: '', lastText: '', stopReason: 'aborted', usage: zeroUsage(), errorStatus: null, retry: false }) };
  } });

const FAILURES = ['rate_limit', 'auth', 'spawn', 'other', 'timeout'] as const;

it('首选因任何原因没答、看不了图的 API 模型接手带图的话：提示里写明首选叫什么和为什么', async () => {
  let told = 0;
  for (const failure of FAILURES) {
    const codex = failure === 'timeout' ? silent() : Object.assign(new ScriptedBrain('codex', () => 'x'), { mode: failure });
    const f = yuanFixture({ brains: { codex }, streamIdleTimeoutMs: 20, ackJudge: null });
    f.yuan.chain.setChain(['codex', 'deepseek']);
    f.fake.plan.push({ text: '接手' });
    acceptInput({ writer: f.writer, ledger: f.ledger, yuan: f.yuan }, { source: 'chat', via: 'web', text: '看看这张', files: [image(f.dataDir)] });
    await f.yuan.settled();
    expect(f.replies().at(-1), failure).toMatchObject({ text: '接手' });
    const sent = f.fake.requests.map((r) => r.body).findLast((b) => b.includes('看看这张')) ?? '';
    const last = String((JSON.parse(sent) as { messages: { content: unknown }[] }).messages.at(-1)?.content).split('\n\n').at(-1);
    expect(last).toContain('Codex'); expect(last).toMatch(WHY[failure]); told++;
    await f.yuan.close();
  }
  expect(told).toBe(5);
});
