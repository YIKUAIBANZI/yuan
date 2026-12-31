// 终端里的看板客户端：和浏览器看板走同一套接口、同一种会话，core 不知道对面是终端。
import { BOARD_HOST, createPairCode } from '../pairing.ts';
import { toLocal } from '../to-local.ts';

/** clean：收到的字要直接画进终端，先去掉控制字符（见 clean）。 */
export type Link = { base: string; cookie: string; clean?: true };
export type Reply = { status: number; ok: boolean; body: unknown };
export type SseEvent = { type: string; data: unknown };

export class CoreDown extends Error {}

/**
 * 网页、工人输出、任务标题都是外来的字，进终端前在这一处洗干净：颜色码去掉，制表符换成空格，别的控制字符和能把字倒着排的方向符画成看得见的记号。
 * 不直接删：批准卡上的命令要让主人看见它藏了东西。
 */
export function clean(text: string): string {
  // eslint-disable-next-line no-control-regex -- 找的就是控制字符
  return text.replace(/\x1b\[[0-9;:]*m/g, '').replace(/\r\n/g, '\n').replace(/\t/g, '    ').replace(/[\0-\x09\x0b-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, (c) => {
    const code = c.charCodeAt(0);
    return code < 0x20 ? String.fromCharCode(0x2400 + code) : code === 0x7f ? '␡' : '�';
  });
}
const parse = (link: Link, json: string): unknown => link.clean ? JSON.parse(json, (_key, value: unknown) => typeof value === 'string' ? clean(value) : value) : JSON.parse(json);

// core 没了：连不上，或者连接被掐（undici 报 fetch failed / terminated，原因在 cause 上）。
const GONE = new Set(['ECONNREFUSED', 'ECONNRESET', 'UND_ERR_SOCKET']);
const gone = (error: unknown) => error instanceof TypeError && GONE.has((error.cause as { code?: string } | undefined)?.code ?? '');

export async function pair(dataDir: string, port: number): Promise<Link> {
  const base = `http://${BOARD_HOST}:${port}`;
  let response: Response;
  try {
    response = await fetch(`${base}/api/pair`, { ...toLocal, method: 'POST', headers: { Origin: base, 'content-type': 'application/json' }, body: JSON.stringify({ code: createPairCode(dataDir).code }) });
  } catch (error) {
    if (gone(error)) throw new CoreDown();
    throw error;
  }
  if (!response.ok) throw new Error(`配对被拒：${response.status} ${await response.text()}`);
  return { base, cookie: (response.headers.get('set-cookie') ?? '').split(';')[0] ?? '' };
}

export async function call(link: Link, method: 'GET' | 'POST', path: string, body?: object): Promise<Reply> {
  let response: Response; let text: string;
  try {
    response = await fetch(`${link.base}${path}`, {
      ...toLocal, method,
      headers: { Cookie: link.cookie, ...(method === 'POST' ? { Origin: link.base, 'content-type': 'application/json' } : {}) },
      ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
    });
    text = await response.text();
  } catch (error) {
    if (gone(error)) throw new CoreDown();
    throw error;
  }
  return { status: response.status, ok: response.ok, body: text && response.headers.get('content-type')?.includes('json') ? parse(link, text) : link.clean ? clean(text) : text };
}

export async function get<T>(link: Link, path: string): Promise<T> {
  const reply = await call(link, 'GET', path);
  if (!reply.ok) throw new Error(`GET ${path} → ${reply.status} ${failText(reply)}`);
  return reply.body as T;
}

/** core 拒绝时的原话：看板 command() 同一个取法。 */
export function failText(reply: Reply): string {
  const body = reply.body;
  if (body !== null && typeof body === 'object') {
    const { error, code } = body as { error?: unknown; code?: unknown };
    if (typeof error === 'string') return error;
    if (typeof code === 'string') return code;
    return JSON.stringify(body);
  }
  return String(body);
}

/** /api/stream 的 SSE：手拆 event/data，注释行（连上、心跳）跳过；流断了（包括 core 没了）就结束。 */
export async function* stream(link: Link, signal: AbortSignal): AsyncGenerator<SseEvent> {
  try {
    const response = await fetch(`${link.base}/api/stream`, { ...toLocal, headers: { Cookie: link.cookie, Accept: 'text/event-stream' }, signal });
    if (!response.ok || !response.body) throw new Error(`事件流连不上：${response.status}`);
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of response.body) {
      buffer += decoder.decode(chunk as Uint8Array, { stream: true }).replace(/\r\n/g, '\n');
      for (let end = buffer.indexOf('\n\n'); end >= 0; end = buffer.indexOf('\n\n')) {
        const block = buffer.slice(0, end); buffer = buffer.slice(end + 2);
        let type = 'message'; const data: string[] = [];
        for (const line of block.split('\n')) {
          if (line.startsWith('event:')) type = line.slice(6).trim();
          else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
        }
        if (data.length) yield { type, data: parse(link, data.join('\n')) };
      }
    }
  } catch (error) {
    // 自己退出时中断的读不算错。
    if (!signal.aborted && !gone(error)) throw error;
  }
}
