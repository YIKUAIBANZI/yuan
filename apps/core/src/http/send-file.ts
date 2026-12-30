import { closeSync, createReadStream, openSync, statSync } from 'node:fs';
import { ReadableStream } from 'node:stream/web';
import type { Context } from 'hono';

/** 回一个文件，头由调用方先设好。WKWebView 放视频只发 Range 请求，回整文件它不放；只认单段，多段和越界一律 416。 */
export function sendFile(c: Context, path: string): Response {
  c.header('Accept-Ranges', 'bytes');
  const size = statSync(path).size;
  const range = c.req.header('Range');
  if (range === undefined) return send(c, path, 0, size - 1, 200);
  const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
  const [start, end] = !match || (match[1] === '' && match[2] === '') ? [NaN, NaN]
    : match[1] === '' ? [Math.max(0, size - Number(match[2])), size - 1]
    : [Number(match[1]), match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1)];
  if (!(start <= end) || start >= size) {
    c.header('Content-Range', `bytes */${size}`);
    return c.body(null, 416);
  }
  c.header('Content-Range', `bytes ${start}-${end}/${size}`);
  return send(c, path, start, end, 206);
}

function send(c: Context, path: string, start: number, end: number, status: 200 | 206): Response {
  // 流里才报「打不开」就晚了，头已经发出去；先开一下，没权限照样回 500 带原因。
  closeSync(openSync(path, 'r'));
  c.header('Content-Length', String(end - start + 1));
  if (end < start) return c.body(null, status);
  return c.body(ReadableStream.from(read(path, start, end)) as globalThis.ReadableStream, status);
}

// 读到第一口才开文件：HEAD 的 body 没人读也没人取消，先开着就漏一个句柄。中途断开时生成器收尾，读流跟着关。
async function* read(path: string, start: number, end: number): AsyncGenerator<Uint8Array> {
  yield* createReadStream(path, { start, end }) as AsyncIterable<Uint8Array>;
}
