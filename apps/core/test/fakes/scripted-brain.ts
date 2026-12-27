// 不起进程的 CLI 大脑替身：降级链测试只关心"谁回了、拿到了什么上下文"。
import { zeroUsage } from '../../src/agent/brain/types.ts';
import type { Availability, BrainFailure, BrainId, BrainModel, BrainProvider, BrainTurn, BrainTurnInput } from '../../src/agent/brain/types.ts';

export class ScriptedBrain implements BrainProvider {
  readonly id: BrainId;
  /** 'ok' 正常回；其余按这类失败结束这一轮。 */
  mode: 'ok' | BrainFailure = 'ok';
  readonly inputs: BrainTurnInput[] = [];
  closed = false;
  private readonly answer: (input: BrainTurnInput) => string;
  constructor(id: BrainId, answer: (input: BrainTurnInput) => string) { this.id = id; this.answer = answer; }
  async detect(): Promise<Availability> { return { ok: true }; }
  health(): Promise<Availability> { return Promise.resolve(this.mode === 'ok' ? { ok: true } : { ok: false, reason: this.mode }); }
  async listModels(): Promise<BrainModel[]> { return [{ id: `${this.id}-default`, label: this.id, efforts: ['low', 'high'], defaultEffort: 'low' }]; }
  async close(): Promise<void> { this.closed = true; }
  startTurn(input: BrainTurnInput): BrainTurn {
    this.inputs.push(input);
    const fail = this.mode;
    const done = (async () => {
      if (fail !== 'ok') return { status: 'error' as const, text: '', lastText: '', stopReason: 'error', usage: zeroUsage(), errorStatus: fail === 'rate_limit' ? 429 : null, retry: true, failure: fail };
      const text = this.answer(input);
      input.onEvent({ type: 'message_start', role: 'assistant' });
      input.onEvent({ type: 'text', delta: text });
      input.onEvent({ type: 'message_end' });
      return { status: 'finished' as const, text, lastText: text, stopReason: 'stop', usage: zeroUsage(), errorStatus: null, retry: false };
    })();
    return { steer: () => {}, abort: () => {}, done };
  }
}
