// Google 个人模式的客户端文件：主人在 Google 的页面上点完「下载 JSON」，元在「下载」文件夹里认出它，取出客户端。
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

export type OwnClient = { client_id: string; client_secret?: string };

const POLL_MS = 1000;
const GIVE_UP_MS = 30 * 60_000;
const NAME = /^client_secret.*\.json$/;
const keys = z.object({ client_id: z.string().min(1), client_secret: z.string().min(1) });
const file = z.union([z.object({ installed: keys }), z.object({ web: keys.extend({ redirect_uris: z.array(z.string()).default([]) }) })]);

/** 文件里的客户端；用不了就回一句原因。网页应用的要登记过元的回调地址，不然授权页会报地址不对。 */
export function readClient(text: string, callback: string): OwnClient | string {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return '这不是 Google 下载的客户端文件'; }
  const parsed = file.safeParse(raw);
  if (!parsed.success) return '这不是 Google 下载的客户端文件';
  if ('web' in parsed.data && !parsed.data.web.redirect_uris.includes(callback)) return '这是网页应用的客户端，应用类型要选「桌面应用」';
  const { client_id, client_secret } = 'web' in parsed.data ? parsed.data.web : parsed.data.installed;
  return { client_id, client_secret };
}

/** 等「下载」文件夹里出现新的客户端文件，每个新文件给一次内容。回一个停下的函数。
 *  全用异步读：第一次碰「下载」时系统会弹窗问主人，同步读会把整个 core 卡住。 */
export function watchDownloads(dir: string, take: (text: string) => void, fail: (why: string) => void): () => void {
  const since = Date.now();
  const seen = new Set<string>();
  let looking = false;
  const stop = () => clearInterval(timer);
  const look = async () => {
    if (looking) return;
    if (Date.now() - since > GIVE_UP_MS) { stop(); fail('未收到下载的文件，请重试'); return; }
    looking = true;
    try {
      for (const name of (await readdir(dir)).filter((n) => NAME.test(n))) {
        // 看 ctime：下载完改名那一刻一定会变，有的浏览器会把 mtime 写成服务器给的时间。
        const s = await stat(join(dir, name));
        const id = `${name}:${s.ctimeMs}`;
        if (s.ctimeMs < since || !s.size || seen.has(id)) continue;
        seen.add(id);
        take(await readFile(join(dir, name), 'utf8'));
      }
    } catch (e) {
      stop();
      fail(`无法读取「下载」文件夹（${(e as NodeJS.ErrnoException).code ?? String(e)}），请选择已下载的文件`);
    } finally { looking = false; }
  };
  const timer = setInterval(() => void look(), POLL_MS).unref();
  return stop;
}
