// 设置 → 通用 的「版本」：这份元是哪一版，GitHub 上有没有更新的。只在主人打开那页时问，不在后台问。
import { readFileSync } from 'node:fs';
import type { Hono } from 'hono';
import { z } from 'zod';
import type { UpdateResponse } from '@yuan/shared';
import { logMemory } from '../log.ts';
import { platform } from '../platform/index.ts';
import type { SettingsDeps } from './http.ts';

const REPO = 'YIKUAIBANZI/yuan';
const KEEP_MS = 6 * 3600_000;
const release = z.object({ tag_name: z.string().regex(/^v?\d+\.\d+\.\d+$/), html_url: z.string().startsWith('https://github.com/'),
  assets: z.array(z.object({ name: z.string() })).default([]) });
/** 两个系统的包放在同一次发布里，但不是每次都齐：没有 Windows 包的那一版，对 Windows 上的主人不算新版。 */
const WINDOWS_PACKAGE = /-windows-x64\.zip$/;

const parts = (version: string) => version.replace(/^v/, '').split('.').map(Number);
const newer = (a: string, b: string) => {
  const [x, y] = [parts(a), parts(b)];
  const at = x.findIndex((n, i) => n !== y[i]);
  return at >= 0 && (x[at] as number) > (y[at] as number);
};

/** ask：问 GitHub 用的 fetch，测试换成假的；Vitest 下不给就不问，不连真平台。 */
export function mountUpdate(app: Hono, deps: Pick<SettingsDeps, 'dataDir' | 'live'>, ask: typeof fetch | null = process.env.VITEST ? null : fetch, now: () => number = Date.now, os = platform.info.os): void {
  const { version: current } = JSON.parse(readFileSync(new URL('../../../../package.json', import.meta.url), 'utf8')) as { version: string };
  const look = async (request: typeof fetch): Promise<UpdateResponse> => {
    try {
      const r = await request(`https://api.github.com/repos/${REPO}/releases/latest`, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'update-check' }, signal: AbortSignal.timeout(8000) });
      if (!r.ok) throw new Error(`GitHub 回了 ${r.status}`);
      const { tag_name, html_url, assets } = release.parse(await r.json());
      const usable = os !== 'windows' || assets.some(({ name }) => WINDOWS_PACKAGE.test(name));
      return usable && newer(tag_name, current) ? { current, latest: tag_name.replace(/^v/, ''), url: html_url } : { current };
    } catch (error) {
      logMemory(deps.dataDir, deps.live.config.timezone, { type: 'update_check_failed', error: String(error), ...(error instanceof Error && error.cause !== undefined && { cause: String(error.cause) }) });
      return { current };
    }
  };
  // 没问到也留 6 小时：连不上 GitHub 的网络里，不让每次打开这页都等 8 秒。
  let last: { at: number; answer: Promise<UpdateResponse> } | undefined;
  app.get('/api/settings/update', async (c) => {
    if (!ask) return c.json({ current } satisfies UpdateResponse);
    if (!last || now() - last.at >= KEEP_MS) last = { at: now(), answer: look(ask) };
    return c.json(await last.answer);
  });
}
