// 本机 agent 想的时候常常几十秒一个事件都不发：没在出字时按想的上限等，出字后才按空闲上限算卡死。
// 时间缩 300 倍：streamIdleTimeoutMs=100 → 出字空闲 100ms，想的上限 600ms。
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { acceptInput } from '../src/agent/input.ts';
import { blindNote } from '../src/agent/brain/cli.ts';
import { zeroUsage } from '../src/agent/brain/types.ts';
import type { Availability, BrainId, BrainModel, BrainProvider, BrainTurn, BrainTurnInput, BrainTurnResult } from '../src/agent/brain/types.ts';
import { ScriptedBrain } from './fakes/scripted-brain.ts';
import { yuanFixture } from './agent-helpers.ts';

const IDLE = 100;
const THINK = IDLE * 6;
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

/** silentMs 毫秒不报任何事件再出字；Infinity 永不响应；stallAfterText 出一个字后再不动。记下被中止时开跑已过多久。 */
class SlowBrain implements BrainProvider {
  readonly id: BrainId;
  readonly inputs: BrainTurnInput[] = [];
  readonly aborts: number[] = [];
  private readonly silentMs: number;
  private readonly stallAfterText: boolean;
  constructor(id: BrainId, silentMs: number, stallAfterText = false) { this.id = id; this.silentMs = silentMs; this.stallAfterText = stallAfterText; }
  async detect(): Promise<Availability> { return { ok: true }; }
  async health(): Promise<Availability> { return { ok: true }; }
  async listModels(): Promise<BrainModel[]> { return [{ id: 'm', label: 'm', efforts: [] }]; }
  async close(): Promise<void> {}
  startTurn(input: BrainTurnInput): BrainTurn {
    this.inputs.push(input);
    const t0 = performance.now();
    let resolve!: (r: BrainTurnResult) => void;
    const done = new Promise<BrainTurnResult>((r) => { resolve = r; });
    const end = (status: 'finished' | 'aborted', text: string) => resolve({ status, text, lastText: text, stopReason: status === 'aborted' ? 'aborted' : 'stop', usage: zeroUsage(), errorStatus: null, retry: false });
    let timer: NodeJS.Timeout | undefined;
    if (Number.isFinite(this.silentMs)) timer = setTimeout(() => {
      input.onEvent({ type: 'message_start', role: 'assistant' });
      input.onEvent({ type: 'text', delta: '想好了' });
      if (this.stallAfterText) return;
      input.onEvent({ type: 'message_end' });
      end('finished', '想好了');
    }, this.silentMs);
    return { steer: () => {}, done, abort: () => { clearTimeout(timer); this.aborts.push(performance.now() - t0); end('aborted', ''); } };
  }
}

function setup(codex: BrainProvider) {
  const f = yuanFixture({ brains: { codex }, streamIdleTimeoutMs: IDLE });
  f.yuan.chain.setChain(['codex', 'deepseek']);
  const switches = () => f.ledger.db.prepare('SELECT from_brain, to_brain, reason FROM brain_switches ORDER BY id').all();
  return { f, switches };
}

const pngFile = () => { const path = join(mkdtempSync(join(tmpdir(), 'yuan-img-')), 'cat.png'); writeFileSync(path, Buffer.from(PNG, 'base64')); return path; };
const sendImage = (f: ReturnType<typeof yuanFixture>, text: string) =>
  acceptInput({ writer: f.writer, ledger: f.ledger, yuan: f.yuan }, { source: 'chat', via: 'web', text, files: [pngFile()] });
/** 发给 DeepSeek 的那条带图的话，最后一段（提示）。 */
const noteSentToDeepSeek = (f: ReturnType<typeof yuanFixture>, text: string) => {
  const body = f.fake.requests.map((r) => r.body).filter((b) => b.includes(text)).at(-1) ?? '';
  const content = (JSON.parse(body) as { messages: { content: unknown }[] }).messages.at(-1)?.content;
  return String(content).split('\n\n').at(-1) ?? '';
};

it('静默超过出字空闲上限、没到想的上限，之后出字：照常答完，不换家', async () => {
  const codex = new SlowBrain('codex', IDLE * 2.5);
  const { f, switches } = setup(codex);
  f.say('在吗'); await f.yuan.settled();
  expect(codex.inputs).toHaveLength(1);
  expect(codex.aborts).toEqual([]);
  expect(f.replies().at(-1)).toMatchObject({ text: '想好了' });
  expect(f.replies().at(-1)).not.toHaveProperty('brain');
  expect(switches()).toEqual([]);
});

it('永不响应：到想的上限才中止，换 DeepSeek 答，首选不记倒下', async () => {
  const codex = new SlowBrain('codex', Infinity);
  const { f, switches } = setup(codex);
  f.fake.plan.push({ text: '我接手' });
  f.say('在吗'); await f.yuan.settled();
  expect(codex.inputs).toHaveLength(1);
  expect(codex.aborts).toHaveLength(1);
  expect(codex.aborts[0]).toBeGreaterThanOrEqual(THINK - 20);
  expect(f.replies().at(-1)).toMatchObject({ text: '我接手', brain: 'deepseek' });
  expect(switches()).toEqual([{ from_brain: 'codex', to_brain: 'deepseek', reason: 'timeout' }]);
  expect(f.yuan.chain.isDown('codex')).toBeUndefined();
});

it('出了字之后停住：按出字空闲上限中止，不等想的上限', async () => {
  const codex = new SlowBrain('codex', 10, true);
  const { f } = setup(codex);
  f.fake.plan.push({ text: '接手' });
  f.say('在吗'); await f.yuan.settled();
  expect(codex.aborts).toHaveLength(1);
  expect(codex.aborts[0]).toBeGreaterThanOrEqual(IDLE);
  expect(codex.aborts[0]).toBeLessThan(THINK - 100);
});

it('首选超时后由看不了图的 DeepSeek 接手带图的话：提示里说清谁没响应、你看不了图', async () => {
  const { f } = setup(new SlowBrain('codex', Infinity));
  f.fake.plan.push({ text: '看不了' });
  sendImage(f, '看看这张'); await f.yuan.settled();
  const note = noteSentToDeepSeek(f, '看看这张');
  expect(note).toContain('Codex 这一轮没响应');
  expect(note).toContain('你看不了这张图');
});

it('首选已被记倒下：这一轮起接手者就收到带原因的提示', async () => {
  const codex = new ScriptedBrain('codex', () => 'x');
  const { f } = setup(codex);
  codex.mode = 'rate_limit';
  f.fake.plan.push({ text: '好' }, { text: '看不了' });
  f.say('先来一句'); await f.yuan.settled();
  sendImage(f, '看看这张'); await f.yuan.settled();
  expect(codex.inputs).toHaveLength(1);
  const note = noteSentToDeepSeek(f, '看看这张');
  expect(note).toContain('Codex 额度用完了');
  expect(note).toContain('你看不了这张图');
});

it('首选自己答、自己看不了图：提示还是原来那句，不带换人的话', async () => {
  const f = yuanFixture();
  f.fake.plan.push({ text: '看不了' });
  sendImage(f, '看看这张'); await f.yuan.settled();
  expect(noteSentToDeepSeek(f, '看看这张')).toBe(blindNote(1));
});

/** 工具在跑 2.5 个想的上限；期间不停来流事件和一句说话。after=true 时工具回来后一声不吭。 */
class ToolBrain implements BrainProvider {
  readonly id = 'codex' as const;
  aborts = 0;
  private readonly quietAfter: boolean;
  constructor(quietAfter: boolean) { this.quietAfter = quietAfter; }
  async detect(): Promise<Availability> { return { ok: true }; }
  async health(): Promise<Availability> { return { ok: true }; }
  async listModels(): Promise<BrainModel[]> { return [{ id: 'm', label: 'm', efforts: [] }]; }
  async close(): Promise<void> {}
  startTurn(input: BrainTurnInput): BrainTurn {
    let resolve!: (r: BrainTurnResult) => void;
    const done = new Promise<BrainTurnResult>((r) => { resolve = r; });
    const end = (status: 'finished' | 'aborted', text: string) => resolve({ status, text, lastText: text, stopReason: status === 'aborted' ? 'aborted' : 'stop', usage: zeroUsage(), errorStatus: null, retry: false });
    const timers: NodeJS.Timeout[] = [];
    input.onEvent({ type: 'tool_start', id: 'c1', name: 'echo', args: {} });
    timers.push(setTimeout(() => input.onEvent({ type: 'activity' }), 50));
    timers.push(setTimeout(() => { input.onEvent({ type: 'message_start', role: 'assistant' }); input.onEvent({ type: 'text', delta: '等' }); input.onEvent({ type: 'message_end' }); }, 100));
    timers.push(setTimeout(() => {
      input.onEvent({ type: 'tool_end', id: 'c1', name: 'echo', result: { content: [], details: {} } as never, isError: false });
      if (this.quietAfter) return;
      input.onEvent({ type: 'message_start', role: 'assistant' }); input.onEvent({ type: 'text', delta: '好了' }); input.onEvent({ type: 'message_end' }); end('finished', '等好了');
    }, THINK * 2.5));
    return { steer: () => {}, done, abort: () => { this.aborts++; timers.forEach(clearTimeout); end('aborted', ''); } };
  }
}

it('工具在跑时来流事件不重新拨表，这一轮不被掐', async () => {
  const codex = new ToolBrain(false);
  const { f, switches } = setup(codex);
  f.say('截图'); await f.yuan.settled();
  expect(codex.aborts).toBe(0);
  expect(f.replies().at(-1)).toMatchObject({ text: expect.stringContaining('好了') });
  expect(switches()).toEqual([]);
});

it('工具回来后重新计时：之后一声不吭，到想的上限被掐，换 DeepSeek', async () => {
  const codex = new ToolBrain(true);
  const { f } = setup(codex);
  f.fake.plan.push({ text: '接手' });
  f.say('截图'); await f.yuan.settled();
  expect(codex.aborts).toBe(1);
  expect(f.replies().at(-1)).toMatchObject({ text: '接手', brain: 'deepseek' });
});
