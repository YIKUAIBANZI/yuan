import { z } from 'zod';
import { dataBlock } from '../data.ts';
import type { ToolEnv, YuanTool } from '../types.ts';
import { readPage } from './page.ts';
import { NoSearchKey, searchWeb, type SearchHit, type WebDeps } from './search.ts';

const PAGE_CHARS = 20_000;
const CACHE_MS = 15 * 60_000;

const text = (value: string) => ({ content: [{ type: 'text' as const, text: value }], details: undefined });

const searchArgs = z.strictObject({
  query: z.string().min(1),
  count: z.number().int().min(1).max(10).default(5),
  freshness: z.enum(['day', 'week', 'month', 'year']).optional(),
  domains: z.array(z.string().min(1)).min(1).max(5).optional(),
});
const fetchArgs = z.strictObject({ url: z.url(), start: z.number().int().min(0).default(0) });

const cache = new Map<string, { at: number; value: unknown }>();
export const clearWebCache = () => cache.clear();

async function cached<T>(key: string, load: () => Promise<T>): Promise<T> {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value as T;
  const value = await load();
  const now = Date.now();
  for (const [k, v] of cache) if (now - v.at >= CACHE_MS) cache.delete(k);
  cache.set(key, { at: now, value });
  return value;
}

const formatHit = (h: SearchHit, i: number) =>
  `${i + 1}. ${h.title}\n${h.url}\n${[h.site, h.published].filter(Boolean).join(' · ')}\n${h.snippet}`;

// 只用到这几样：工人的工具口也拿它执行，不用拼整个 ToolEnv。
export type WebEnv = Pick<ToolEnv, 'config' | 'runSecurity'> & { turn: { signal: AbortSignal } };

export function webTools(env: WebEnv): YuanTool[] {
  // 手的环境已去掉密钥，搜索 key 只能从 core 自己的环境取。
  const deps: WebDeps = { config: env.config, hostEnv: process.env, runSecurity: env.runSecurity };
  const signalOf = (signal?: AbortSignal) => (signal ? AbortSignal.any([env.turn.signal, signal]) : env.turn.signal);

  const search: YuanTool = {
    name: 'web_search',
    label: '搜索网页',
    description: '搜网页，返回标题、链接、摘要。需要最新信息或不确定的事实时用。查英文的产品和文档，用英文词搜。找官方说法，先用 domains 限到官网。搜不到就换一次说法；还不行，告诉主人没查到，不凭记忆答。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1 },
        count: { type: 'integer', minimum: 1, maximum: 10, description: '要几条，默认 5' },
        freshness: { type: 'string', enum: ['day', 'week', 'month', 'year'], description: '只要多近的结果，默认不限' },
        domains: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 5, description: '只要这些站的结果，如 docs.x.ai' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    async execute(_id, args, signal) {
      const q = searchArgs.parse(args);
      const key = JSON.stringify({ ...q, domains: q.domains && [...q.domains].sort() });
      const result = await cached(`search:${key}`, async () => {
        try {
          return await searchWeb(q, deps, signalOf(signal));
        } catch (e) {
          if (e instanceof NoSearchKey) throw new Error('没配搜索 key。让主人打开设置 → 连接器 → 可用，在「搜索」里填 Brave 或 Tavily 的 key，填完马上能搜', { cause: e });
          throw e;
        }
      });
      const body = result.hits.length ? result.hits.map(formatHit).join('\n\n') : '没搜到结果';
      return text(`${dataBlock('web_search', `搜索后端：${result.provider}\n${body}`)}\n用了哪几条，回答末尾列出标题和链接。`);
    },
  };

  const fetchPage: YuanTool = {
    name: 'web_fetch',
    label: '读网页',
    description: '读一个网页或 PDF 的文字（转成 Markdown，不跑脚本）。每次最多 2 万字，没读完会给下一个 start。',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'http 或 https 链接' },
        start: { type: 'integer', minimum: 0, description: '从正文第几个字接着读，取自上一次结果的末行' },
      },
      required: ['url'],
      additionalProperties: false,
    },
    async execute(_id, args, signal) {
      const { url, start } = fetchArgs.parse(args);
      const page = await cached(`page:${url}`, () => readPage(url, deps, signalOf(signal)));
      const from = Math.min(start, page.text.length);
      const end = Math.min(from + PAGE_CHARS, page.text.length);
      const lines = [page.finalUrl, `共 ${page.text.length} 字，本次 ${from}–${end}`, page.text.slice(from, end)];
      if (end < page.text.length) lines.push(`没读完，接着读用 start=${end}`);
      return text(dataBlock('web_fetch', lines.join('\n')));
    },
  };

  return [search, fetchPage];
}
