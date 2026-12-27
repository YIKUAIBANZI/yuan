import type { Config } from '../../config.ts';
import { resolveKey, type RunSecurity } from '../../secrets.ts';

export type Freshness = 'day' | 'week' | 'month' | 'year';
export type SearchQuery = { query: string; count: number; freshness?: Freshness; domains?: string[] };
export type SearchHit = { title: string; url: string; site?: string; published?: string; snippet: string };
export type ProviderName = 'brave' | 'tavily' | 'deepseek';
export const PROVIDER_ORDER: readonly ProviderName[] = ['brave', 'tavily', 'deepseek'];
export type WebDeps = { config: Config; hostEnv: NodeJS.ProcessEnv; runSecurity?: RunSecurity };

const REQUEST_MS = 30_000;

export const withTimeout = (signal: AbortSignal) => AbortSignal.any([signal, AbortSignal.timeout(REQUEST_MS)]);

export function providerKey(name: ProviderName, deps: WebDeps): Promise<string | undefined> {
  return resolveKey({ key: deps.config.search[name].key }, { env: deps.hostEnv, runSecurity: deps.runSecurity });
}

/** 一个搜索 key 都没配；去哪填由工具层告诉模型。 */
export class NoSearchKey extends Error {}

const BRAVE_FRESH = { day: 'pd', week: 'pw', month: 'pm', year: 'py' } as const;
const FRESH_DAYS = { day: 1, week: 7, month: 30, year: 365 } as const;
const stripTags = (s: string) => s.replace(/<[^>]+>/g, '').trim();

// 各家返回的字段只用到几个，且都可能缺，不逐层定义类型。
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Raw = Record<string, any>;

async function post(url: string, key: string, body: object, signal: AbortSignal): Promise<Raw> {
  return request(url, { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, signal);
}

async function request(url: string, init: RequestInit, signal: AbortSignal): Promise<Raw> {
  const res = await fetch(url, { ...init, signal: withTimeout(signal) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as Raw;
}

export async function searchOne(name: ProviderName, key: string, q: SearchQuery, deps: WebDeps, signal: AbortSignal): Promise<SearchHit[]> {
  const base = deps.config.search[name].base_url;
  try {
    if (name === 'brave') {
      const sites = q.domains?.length ? ` ${q.domains.map((d) => `site:${d}`).join(' OR ')}` : '';
      const params = new URLSearchParams({ q: q.query + sites, count: String(q.count), text_decorations: 'false' });
      if (q.freshness) params.set('freshness', BRAVE_FRESH[q.freshness]);
      const body = await request(`${base}/res/v1/web/search?${params}`, { headers: { 'X-Subscription-Token': key, Accept: 'application/json' } }, signal);
      return (body.web?.results ?? []).map((r: Raw) => ({
        title: r.title, url: r.url, site: r.meta_url?.hostname, published: r.age ?? r.page_age, snippet: stripTags(r.description ?? ''),
      }));
    }
    if (name === 'tavily') {
      const body = await post(`${base}/search`, key, {
        query: q.query, max_results: q.count, search_depth: 'basic', time_range: q.freshness, include_domains: q.domains,
      }, signal);
      return (body.results ?? []).map((r: Raw) => ({ title: r.title, url: r.url, published: r.published_date, snippet: r.content ?? '' }));
    }
    // DeepSeek 没有时效和限站字段，写成查询里的 site: / after: 运算符；查询最长 128 字。
    const ops = [
      q.domains?.length ? q.domains.map((d) => `site:${d}`).join(' OR ') : '',
      q.freshness ? `after:${new Date(Date.now() - FRESH_DAYS[q.freshness] * 86_400_000).toISOString().slice(0, 10)}` : '',
    ].filter(Boolean);
    const suffix = ops.length ? ` ${ops.join(' ')}` : '';
    const body = await post(`${base}/v1/tools/search`, key, { query: q.query.slice(0, 128 - suffix.length) + suffix, count: q.count }, signal);
    return (body.results ?? []).map((r: Raw) => ({
      title: r.title, url: r.url, site: r.site_name ?? undefined, published: r.date ?? undefined, snippet: r.summary || r.snippet || '',
    }));
  } catch (e) {
    // 模型要读到是哪一家、为什么挂。
    const why = e instanceof Error && e.name === 'TimeoutError' ? '搜索超时' : `搜索失败：${e instanceof Error ? e.message : e}`;
    throw new Error(`${name} ${why}`, { cause: e });
  }
}

export async function searchWeb(q: SearchQuery, deps: WebDeps, signal: AbortSignal): Promise<{ provider: ProviderName; hits: SearchHit[] }> {
  let firstError: Error | undefined;
  let answered: ProviderName | undefined;
  for (const name of PROVIDER_ORDER) {
    const key = await providerKey(name, deps);
    if (!key) continue;
    try {
      const hits = await searchOne(name, key, q, deps, signal);
      if (hits.length) return { provider: name, hits };
      answered ??= name;
    } catch (e) {
      // 本轮被取消就不再换下一家。
      if (signal.aborted) throw e;
      firstError ??= e as Error;
    }
  }
  if (answered) return { provider: answered, hits: [] };
  throw firstError ?? new NoSearchKey('没配搜索 key');
}
