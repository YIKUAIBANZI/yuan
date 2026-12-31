// 本机装了哪些 Chromium 系浏览器、各有哪些 Profile。每个浏览器只读 `Local State` 这一个文件，别的一概不碰。
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { BROWSERS } from '../platform/browsers.ts';
import type { ChromePort } from '../platform/index.ts';

const localState = z.object({ profile: z.object({ info_cache: z.record(z.string(), z.object({ name: z.string(), user_name: z.string().optional() })) }) });

/** id 是 `<浏览器>/<目录名>`；group 是浏览器名，app 是拿去打开它的那个，bundle 只有 Mac 上有，dir 是 Profile 的目录名。 */
export type BrowserProfile = { id: string; group: string; app: string; bundle: string; dir: string; name: string; email?: string };
export type Scan = () => BrowserProfile[];

/** 找不到了的 Profile 还剩编号：拆出它是哪个浏览器的哪个目录。 */
export function splitId(id: string): { group: string; bundle: string; dir: string } {
  const cut = id.indexOf('/');
  const name = id.slice(0, cut);
  const browser = BROWSERS[name];
  return { group: browser?.label ?? name, bundle: browser?.bundle ?? '', dir: id.slice(cut + 1) };
}

/** 每次调用现扫一遍。读不了的浏览器跳过，同一个原因只记一次；日志里不带文件内容，里面有邮箱。 */
export function profileScanner(log: (entry: { type: string; browser: string; reason: string }) => void, chrome: Pick<ChromePort, 'installed'>, home?: string): Scan {
  const logged = new Map<string, string>();
  const read = (data: string) => {
    const file = join(data, 'Local State');
    if (!existsSync(file)) return {};
    return localState.parse(JSON.parse(readFileSync(file, 'utf8'))).profile.info_cache;
  };
  return () => chrome.installed(home).flatMap(({ id, label, app, bundle = '', data }) => {
    try {
      const found = Object.entries(read(data));
      logged.delete(id);
      return found.sort(([a], [b]) => a.localeCompare(b, 'en', { numeric: true }))
        .map(([dir, p]) => ({ id: `${id}/${dir}`, group: label, app, bundle, dir, name: p.name, ...(p.user_name && { email: p.user_name }) }));
    } catch (e) {
      const reason = e instanceof SyntaxError ? 'JSON 坏了' : e instanceof z.ZodError ? '结构不对' : String((e as NodeJS.ErrnoException).code ?? e);
      if (logged.get(id) !== reason) { logged.set(id, reason); log({ type: 'browser_profiles_failed', browser: id, reason }); }
      return [];
    }
  });
}
