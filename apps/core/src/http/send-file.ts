import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import type { Context } from 'hono';

/** 回一个文件，头由调用方先设好。WKWebView 放视频只发 Range 请求，回整文件它不放；只认单段，多段和越界一律 416。 */
export function sendFile(c: Context, path: string): Response {
  c.header('Accept-Ranges', 'bytes');
  const range = c.req.header('Range');
  if (range === undefined) return c.body(readFileSync(path));
  const size = statSync(path).size;
  const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
  const [start, end] = !match || (match[1] === '' && match[2] === '') ? [NaN, NaN]
    : match[1] === '' ? [Math.max(0, size - Number(match[2])), size - 1]
    : [Number(match[1]), match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1)];
  if (!(start <= end) || start >= size) {
    c.header('Content-Range', `bytes */${size}`);
    return c.body(null, 416);
  }
  const slice = Buffer.alloc(end - start + 1);
  const fd = openSync(path, 'r');
  try { readSync(fd, slice, 0, slice.length, start); } finally { closeSync(fd); }
  c.header('Content-Range', `bytes ${start}-${end}/${size}`);
  c.header('Content-Length', String(slice.length));
  return c.body(slice, 206);
}
