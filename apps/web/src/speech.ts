import type { MachineInfo, SpeechCommand, SpeechEvent, SpeechState, SpeechTransport } from '@yuan/shared';
import { WINDOWS } from './device.ts';

export type SpeechBridge = SpeechTransport;
export type SpeechView = { state: SpeechState; partial: string };
type Callbacks = { changed: (view: SpeechView) => void; final: (text: string) => void; error: (message: string) => void; level?: (value: number) => void };

export function speechBridge(): SpeechBridge | undefined {
  return (window as unknown as { webkit?: { messageHandlers?: { yuanSpeech?: SpeechBridge } } }).webkit?.messageHandlers?.yuanSpeech;
}

/** 画不画话筒：Mac 壳里能听写；Mac 上用浏览器开的，点了说去桌面端用。Windows 那头没有能去的地方，不画。
 *  浏览器自带的 SpeechRecognition 会把录音传给浏览器厂商，不用。 */
export const micShown = (machine: MachineInfo) => speechBridge() !== undefined || (!WINDOWS && machine.os === 'mac');

/** 每次听写独立订阅，取消时先摘监听，迟到的识别结果不能落进另一条对话。 */
export class SpeechInput {
  private session: { id: string; final: boolean } | null = null;
  private state: SpeechState = 'idle';
  private partial = '';
  private target: Pick<Window, 'addEventListener' | 'removeEventListener'>;
  private bridge: SpeechBridge | undefined;
  private callbacks: Callbacks;
  constructor(target: Pick<Window, 'addEventListener' | 'removeEventListener'>, bridge: SpeechBridge | undefined, callbacks: Callbacks) {
    this.target = target; this.bridge = bridge; this.callbacks = callbacks;
  }

  private changed(state: SpeechState, partial = this.partial) {
    this.state = state; this.partial = partial; this.callbacks.changed({ state, partial });
  }

  private event = (event: Event) => {
    const value = (event as CustomEvent<SpeechEvent>).detail;
    if (!this.session || value.sessionId !== this.session.id) return;
    switch (value.type) {
      case 'ready': if (this.state === 'starting') this.changed('listening'); break;
      case 'input_end': this.changed('finishing'); break;
      case 'partial': if (!this.session.final) this.changed(this.state, value.text); break;
      case 'level': if (this.state === 'listening') this.callbacks.level?.(value.value); break;
      case 'final':
        if (!this.session.final) { this.session.final = true; this.callbacks.final(value.text); this.changed('finishing', ''); }
        break;
      case 'error': this.callbacks.error(value.message); break;
      case 'end': this.detach(); this.changed('idle', ''); break;
    }
  };

  toggle() {
    if (this.state === 'starting') { this.cancel(); return; }
    if (this.state === 'finishing') return;
    if (this.session) {
      this.changed('finishing');
      this.request({ op: 'finish', sessionId: this.session.id });
      return;
    }
    if (!this.bridge) { this.callbacks.error('语音输入需要在 Mac 桌面端使用'); return; }
    this.session = { id: crypto.randomUUID(), final: false };
    this.target.addEventListener('yuan:speech', this.event);
    this.changed('starting', '');
    this.request({ op: 'start', sessionId: this.session.id, source: 'microphone', locale: 'zh-CN' });
  }

  private request(request: SpeechCommand) {
    void this.bridge?.postMessage(request).catch((error: unknown) => {
      if (this.session?.id !== request.sessionId) return;
      this.callbacks.error(error instanceof Error ? error.message : String(error));
      this.cancel();
    });
  }

  private detach() { this.target.removeEventListener('yuan:speech', this.event); this.session = null; }

  cancel() {
    const id = this.session?.id;
    this.detach(); this.changed('idle', '');
    if (id) void this.bridge?.postMessage({ op: 'cancel', sessionId: id }).catch(() => { /* 已取消的会话不再接收结果。 */ });
  }
}

export type SpeechAnchor = { draft: string; start: number; end: number };

/** 这次听写的字落在草稿的哪儿：前面是什么、后面是什么。草稿被手改过就接在末尾。 */
export function aroundSpeech(current: string, anchor: SpeechAnchor): [before: string, after: string] {
  if (current === anchor.draft) return [current.slice(0, anchor.start), current.slice(anchor.end)];
  return [current + (current && !/\s$/.test(current) ? ' ' : ''), ''];
}

export function insertSpeech(current: string, text: string, anchor: SpeechAnchor) {
  if (text === '') return current;
  const [before, after] = aroundSpeech(current, anchor);
  return before + text + after;
}

/** 预览里的一小段字，和它怎么出来：new 是刚说的，fix 是回头改的，still 没变。 */
export type SpeechBit = { at: number; text: string; how: 'new' | 'fix' | 'still' };

/** partial 每次都是整句：和上次比，头尾一样的原样留着，只有中间变了的那段重新出来。 */
export function nextBits(bits: SpeechBit[], text: string): SpeechBit[] {
  const old = bits.map(bit => bit.text).join('');
  if (old === text) return bits;
  let head = 0, tail = 0;
  while (head < old.length && old[head] === text[head]) head++;
  while (tail < Math.min(old.length, text.length) - head && old.at(-1 - tail) === text.at(-1 - tail)) tail++;
  const kept = bits.filter(bit => bit.at + bit.text.length <= head);
  const from = kept.reduce((sum, bit) => sum + bit.text.length, 0), to = text.length - tail;
  return [
    ...kept,
    ...(from < head ? [{ at: from, text: text.slice(from, head), how: 'still' as const }] : []),
    ...(head < to ? [{ at: head, text: text.slice(head, to), how: head + tail === old.length ? 'new' as const : 'fix' as const }] : []),
    ...(tail > 0 ? [{ at: to, text: text.slice(to), how: 'still' as const }] : []),
  ];
}
