// 设置 → 连接器 目录里「搜索」那一类的 Brave、Tavily：填 key。真搜一次通了才进钥匙串；只进不出，接口从不把它读回去。
import type { Hono } from 'hono';
import { z } from 'zod';
import type { SearchResponse } from '@yuan/shared';
import { providerKey, searchOne } from '../agent/hands/search.ts';
import { logMemory } from '../log.ts';
import { askError, KEY_ERROR, keychainEntry, MODEL_KEY_PATTERN } from '../secrets.ts';
import type { SettingsDeps } from './http.ts';
import { logoOf } from './mcp-logos.ts';

// DeepSeek 也能搜，用的是模型那把 key，不在这里填。
const PROVIDERS = [
  { id: 'brave', name: 'Brave', blurb: '网页搜索', url: 'https://api-dashboard.search.brave.com/app/keys' },
  { id: 'tavily', name: 'Tavily', blurb: '网页搜索和正文提取', url: 'https://app.tavily.com/home' },
] as const;
const keyBody = z.strictObject({ key: z.string().trim() });
const TRY_MS = 15_000;

/** 真搜一次没通时，回一句知道接下来怎么办的话。Brave 不认 key 回 422，Tavily 回 401。 */
function whyNot(name: string, error: unknown): string {
  const status = Number(/^HTTP (\d{3})$/.exec((error as Error).message)?.[1]);
  if (!status) return `无法连接 ${name}，请检查网络后重试`;
  if ([401, 403, 422].includes(status)) return `${name} 不接受此密钥，请到官网重新复制`;
  // 432、433 是 Tavily 自己的：套餐用完、按量的上限到了。
  if ([402, 429, 432, 433].includes(status)) return `${name} 提示额度已用完或请求过快`;
  return `${name} 报错 ${status}，请稍后重试`;
}

export function mountSearch(app: Hono, deps: Pick<SettingsDeps, 'dataDir' | 'live' | 'env' | 'runSecurity' | 'emit'>): void {
  const { config } = deps.live;
  const web = { config, hostEnv: deps.env, runSecurity: deps.runSecurity };
  const keychain = keychainEntry({ env: deps.env, runSecurity: deps.runSecurity });
  const view = async (): Promise<SearchResponse> => ({
    // 读一次钥匙串几十毫秒，两条一起读。
    providers: await Promise.all(PROVIDERS.map(async ({ url, ...p }) => {
      const at = config.search[p.id].key;
      const has = await providerKey(p.id, web) !== undefined;
      const logo = logoOf(p.id);
      return {
        ...p, category: '搜索', ...(logo && { logo }), form: { fields: [{ id: 'key', label: 'API key', secret: true as const }], link: { label: '获取 API key', url } }, state: has ? 'connected' as const : 'available' as const,
        ...(at.source === 'env' && { fixed: true as const, ...(!has && { why: `配置里写的环境变量 ${at.name} 没有值` }) }),
      };
    })),
  });
  const changed = () => { deps.emit({ type: 'settings.changed', data: { key: 'search' } }); return view(); };
  const find = (id: string) => PROVIDERS.find((p) => p.id === id);
  const FIXED = { error: 'key 写在配置文件指的环境变量里，要在那边改' };

  app.get('/api/settings/search', async (c) => c.json(await view()));
  app.put('/api/settings/search/:id', async (c) => {
    const p = find(c.req.param('id'));
    if (!p) return c.json({ error: '没有这家搜索' }, 404);
    const at = config.search[p.id].key;
    if (at.source === 'env') return c.json(FIXED, 400);
    const body = keyBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: '参数无效' }, 400);
    const { key } = body.data;
    if (!MODEL_KEY_PATTERN.test(key)) return c.json({ error: KEY_ERROR }, 400);
    try { await searchOne(p.id, key, { query: 'hello', count: 1 }, web, AbortSignal.timeout(TRY_MS)); } catch (error) {
      // searchOne 外面包了一句给模型看的，里面那层才是原始报错。
      const { cause } = error as Error;
      logMemory(deps.dataDir, config.timezone, { type: 'search_key_failed', provider: p.id, text: askError(cause, [key]) });
      return c.json({ error: whyNot(p.name, cause) }, 400);
    }
    await keychain.set(at.service, at.account, key);
    return c.json(await changed());
  });
  app.delete('/api/settings/search/:id', async (c) => {
    const p = find(c.req.param('id'));
    if (!p) return c.json({ error: '没有这家搜索' }, 404);
    const at = config.search[p.id].key;
    if (at.source === 'env') return c.json(FIXED, 400);
    await keychain.delete(at.service, at.account);
    return c.json(await changed());
  });
}
