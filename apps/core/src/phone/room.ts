import { WebSocket } from 'undici';
import { newHello, roomOf, Sealer } from './channel.ts';

export type Peer = { send(message: object): void; drop(): void };
type Guest = { receive(message: unknown): void; left(): void };
export type Room = { close(): void; ready: Promise<void> };

// 中继每 20 秒说一句，三句没到就当断了。
const SILENT_MS = 65_000;
const RETRY_MAX_MS = 30_000;

/** 往中继开一个房间，断了自己重连，直到 close。ready 是第一次开成；头一回就没开成会拒绝，之后照样接着试。 */
export function openRoom({ relay, key, secret, guest, retryMs = 1000 }: { relay: string; key: string; secret: Buffer; guest: (peer: Peer) => Guest; retryMs?: number }): Room {
  let closed = false; let wait = retryMs; let socket: WebSocket | undefined; let again: NodeJS.Timeout | undefined;
  let opened = () => {}; let failed: (why: Error) => void = () => {};
  const ready = new Promise<void>((resolve, reject) => { opened = resolve; failed = reject; });
  ready.catch(() => {});

  const connect = () => {
    const ws = socket = new WebSocket(`${relay.replace(/\/$/, '')}/host`, { headers: { 'x-yuan-room': roomOf(secret), 'x-yuan-key': key } });
    ws.binaryType = 'arraybuffer';
    let sealer: Sealer | undefined; let inside: Guest | undefined; let hushed: NodeJS.Timeout | undefined;
    const heard = () => { clearTimeout(hushed); hushed = setTimeout(() => ws.close(), SILENT_MS); };
    const leave = () => { sealer = undefined; const g = inside; inside = undefined; g?.left(); };
    ws.addEventListener('open', () => { wait = retryMs; heard(); opened(); });
    ws.addEventListener('message', ({ data }) => {
      heard();
      // 文字是中继自己说的：手机来了、走了、心跳。
      if (typeof data === 'string') { if (data !== 'hb') leave(); return; }
      const frame = Buffer.from(data as ArrayBuffer);
      if (!sealer) {
        if (frame.length !== 32) return;
        const hello = newHello();
        const mine = sealer = new Sealer(secret, frame, hello, 'host');
        ws.send(hello);
        inside = guest({ send: (m) => { if (sealer === mine && ws.readyState === WebSocket.OPEN) ws.send(mine.seal(m)); }, drop: () => ws.close() });
        return;
      }
      // 对面没有这把密钥、帧被动过、说的不是人话：这条连接不能再用。
      try { inside?.receive(sealer.open(frame)); } catch { ws.close(); }
    });
    ws.addEventListener('close', () => {
      clearTimeout(hushed); leave();
      failed(new Error('连不上中继'));
      if (closed) return;
      again = setTimeout(connect, wait); wait = Math.min(wait * 2, RETRY_MAX_MS);
    });
    // 错误后面必有 close，重连在那里做。
    ws.addEventListener('error', () => {});
  };
  connect();
  return { ready, close: () => { closed = true; clearTimeout(again); socket?.close(); } };
}
