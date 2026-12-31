// 和扩展之间的线：core 发 chrome.* 调用过去，扩展回结果、报事件。一个装了扩展的 Profile 一条线；谁用哪条由 ChromeDesk 自己挑，一条线可以同时给两台用。
import type { EventEmitter } from 'node:events';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';

// 由 manifest.json 里的 key 定死，换 key 要一起改。
export const EXTENSION_ID = 'iehahilfmkjiblionnimnffllcjcladf';
const PATH = '/chrome';

type Waiting = { resolve: (value: never) => void; reject: (e: Error) => void };

export class Link {
  /** 扩展在这个 Profile 里给自己起的编号；旧版扩展没有。 */
  readonly id: string | undefined;
  private readonly ws: WebSocket;
  private last = 0;
  private readonly waiting = new Map<number, Waiting>();

  constructor(ws: WebSocket, id: string | undefined, on: { event: (method: string, params: unknown[]) => void; closed: () => void }) {
    this.ws = ws;
    this.id = id;
    const beat = setInterval(() => ws.send('{}'), 20_000);
    ws.on('message', (data) => {
      const m = JSON.parse(String(data)) as { id?: number; result?: never; error?: string; method: string; params: unknown[] };
      if (m.id === undefined) { on.event(m.method, m.params); return; }
      const w = this.waiting.get(m.id);
      this.waiting.delete(m.id);
      if (m.error === undefined) w?.resolve(m.result as never); else w?.reject(new Error(m.error));
    });
    ws.on('close', () => {
      clearInterval(beat);
      for (const w of this.waiting.values()) w.reject(new Error('Chrome 那头断开了'));
      this.waiting.clear();
      on.closed();
    });
  }

  call<T = unknown>(method: string, ...params: unknown[]): Promise<T> {
    if (this.ws.readyState !== this.ws.OPEN) return Promise.reject(new Error('Chrome 那头断开了'));
    const id = ++this.last;
    return new Promise<T>((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close(): void { this.ws.close(); }
}

type Listener = { event: (link: Link, method: string, params: unknown[]) => void; changed: () => void };

/** 连着的所有线，先连上的在前。 */
export class Lines {
  readonly all = new Set<Link>();
  private readonly listeners = new Set<Listener>();
  private readonly sockets = new WebSocketServer({ noServer: true });

  listen(on: Listener): void { this.listeners.add(on); }

  /** 扩展从 core 的端口连进来。只认它：网页也能往本机端口连，但改不了自己的 Origin。 */
  mount(server: EventEmitter): void {
    server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      const { pathname, searchParams } = new URL(req.url ?? '', 'http://core');
      if (pathname !== PATH || req.headers.origin !== `chrome-extension://${EXTENSION_ID}`) { socket.destroy(); return; }
      this.sockets.handleUpgrade(req, socket, head, (ws) => {
        const link: Link = new Link(ws, searchParams.get('id') ?? undefined, {
          event: (method, params) => { for (const l of this.listeners) l.event(link, method, params); },
          closed: () => { this.all.delete(link); this.tell(); },
        });
        this.all.add(link);
        this.tell();
      });
    });
  }

  close(): void { for (const link of this.all) link.close(); this.sockets.close(); }

  private tell(): void { for (const l of this.listeners) l.changed(); }
}
