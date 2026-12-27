import type { SpeechCommand, SpeechEvent, SpeechState, SpeechTransport } from '@yuan/shared';

export type SpeechBridge = SpeechTransport;
export type SpeechView = { state: SpeechState; partial: string };
type Callbacks = { changed: (view: SpeechView) => void; final: (text: string) => void; error: (message: string) => void; level?: (value: number) => void };

export function speechBridge(): SpeechBridge | undefined {
  return (window as unknown as { webkit?: { messageHandlers?: { yuanSpeech?: SpeechBridge } } }).webkit?.messageHandlers?.yuanSpeech;
}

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

export function insertSpeech(current: string, text: string, anchor: { draft: string; start: number; end: number }) {
  if (text === '') return current;
  if (current === anchor.draft) return current.slice(0, anchor.start) + text + current.slice(anchor.end);
  return current + (current && !/\s$/.test(current) ? ' ' : '') + text;
}
