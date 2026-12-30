import { writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import { AcpBrain } from '../../src/agent/brain/acp.ts';
import { CodexBrain } from '../../src/agent/brain/codex.ts';
import type { BrainFailure, BrainProvider, BrainTurn, BrainTurnInput, BrainTurnResult } from '../../src/agent/brain/types.ts';
import { zeroUsage } from '../../src/agent/brain/types.ts';
import { acceptInput } from '../../src/agent/input.ts';
import { yuanFixture } from '../agent-helpers.ts';
import { ScriptedBrain } from '../fakes/scripted-brain.ts';
import { brainRig } from './brain-rig.ts';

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
/** 首选 codex 按指定原因答不上，看谁接手。 */
async function turn(failure: BrainFailure, takers: Record<string, BrainProvider>, picture: boolean) {
  const codex = failure === 'timeout' ? silent() : Object.assign(new ScriptedBrain('codex', () => 'x'), { mode: failure });
  const f = yuanFixture({ brains: { codex, ...takers }, streamIdleTimeoutMs: 20, ackJudge: null });
  f.yuan.chain.setChain(['codex', takers.claude ? 'claude' : 'deepseek']);
  if (!takers.claude) f.fake.plan.push({ text: '接手' });
  acceptInput({ writer: f.writer, ledger: f.ledger, yuan: f.yuan }, { source: 'chat', via: 'web', text: '看看这张', ...(picture && { files: [image(f.dataDir)] }) });
  await f.yuan.settled();
  expect(f.replies().at(-1), failure).toMatchObject({ text: '接手' });
  return f;
}

it('首选因任何原因没答、别家 CLI 接手：接手的拿到首选叫什么和为什么，带不带图都一样；首选自己答时不带', async () => {
  // 带图全试；不带图的话和原因无关，挑一种。
  const cases = [...FAILURES.map((f) => [f, true] as const), ['auth', false] as const];
  for (const [failure, picture] of cases) {
    const claude = new ScriptedBrain('claude', () => '接手');
    const f = await turn(failure, { claude }, picture);
    const standIn = claude.inputs.at(-1)?.standIn;
    expect(standIn, failure).toContain('Codex'); expect(standIn).toMatch(WHY[failure]);
    await f.yuan.close();
  }
  expect(cases.length).toBe(6);
  const first = new ScriptedBrain('codex', () => '我答');
  const f = yuanFixture({ brains: { codex: first }, ackJudge: null });
  f.yuan.chain.setChain(['codex', 'deepseek']);
  f.say('在吗'); await f.yuan.settled();
  expect(first.inputs.map((i) => i.standIn)).toEqual([undefined]);
});

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
const sibling = (name: string) => fileURLToPath(new URL(`../fakes/${name}`, import.meta.url));

it('看不了图的本机 agent 接手时，发给它的话里带着接手的原因', async () => {
  const seen: string[] = [];
  for (const kind of ['codex', 'acp'] as const) {
    const rig = brainRig(); cleanups.push(rig.dispose);
    const log = join(rig.dir, 'acp.jsonl');
    const brain = kind === 'codex' ? new CodexBrain({ ...rig.options, bin: [process.execPath, sibling('fake-codex.mjs'), '--scenario=blind'] })
      : new AcpBrain({ ...rig.options, bin: [process.execPath], kind: 'claude', command: { command: process.execPath, args: [sibling('fake-acp-brain.mjs'), `--log=${log}`] } });
    cleanups.push(() => brain.close());
    const standIn = `某家 ${kind} 这一轮没响应`;
    const input: Partial<BrainTurnInput> = { standIn, model: kind === 'codex' ? 'fake-model' : 'sonnet', pending: [{ id: 'u1', role: 'user', text: '看看', at: 1, seq: 1, images: [{ path: image(rig.dir), mime: 'image/png' }] }] };
    expect((await brain.startTurn(rig.input({}, input)).done).status).toBe('finished');
    const file = kind === 'codex' ? join(rig.dir, 'brain', 'codex', 'web', 'fake-log.jsonl') : log;
    expect(readFileSync(file, 'utf8')).toContain(standIn);
    seen.push(kind);
  }
  expect(seen).toEqual(['codex', 'acp']);
});
