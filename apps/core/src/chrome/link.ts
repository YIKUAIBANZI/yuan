// 和扩展之间那条线：core 发 chrome.* 调用过去，扩展回结果、报事件。
import type { WebSocket } from 'ws';

type Waiting = { resolve: (value: never) => void; reject: (e: Error) => void };

export class Link {
  private ws: WebSocket | undefined;
  private last = 0;
  private readonly waiting = new Map<number, Waiting>();
  private readonly on: { event: (method: string, params: unknown[]) => void; changed: () => void };
  constructor(on: Link['on']) { this.on = on; }

  get connected(): boolean { return this.ws !== undefined; }

  /** 同时只认一个 Chrome 资料：第二个连上来的先回绝，它每半分钟再试。 */
  accept(ws: WebSocket): void {
    if (this.ws) { ws.close(1000, 'busy'); return; }
    this.ws = ws;
    const beat = setInterval(() => ws.send('{}'), 20_000);
    ws.on('message', (data) => {
      const m = JSON.parse(String(data)) as { id?: number; result?: never; error?: string; method: string; params: unknown[] };
      if (m.id === undefined) { this.on.event(m.method, m.params); return; }
      const w = this.waiting.get(m.id);
      this.waiting.delete(m.id);
      if (m.error === undefined) w?.resolve(m.result as never); else w?.reject(new Error(m.error));
    });
    ws.on('close', () => {
      clearInterval(beat);
      this.ws = undefined;
      for (const w of this.waiting.values()) w.reject(new Error('Chrome 那头断开了'));
      this.waiting.clear();
      this.on.changed();
    });
    this.on.changed();
  }

  call<T = unknown>(method: string, ...params: unknown[]): Promise<T> {
    const ws = this.ws;
    if (!ws) return Promise.reject(new Error('Chrome 那头没连上'));
    const id = ++this.last;
    return new Promise<T>((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close(): void { this.ws?.close(); }
}
