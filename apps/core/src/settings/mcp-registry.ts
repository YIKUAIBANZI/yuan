// 目录以外的连接器从 MCP 官方登记处搜。登记谁都能做，所以只留贴上就能连的远端地址，服务开在发布者自己域名下的排前面。
import { z } from 'zod';
import type { McpFound } from '@yuan/shared';

export const REGISTRY = 'https://registry.modelcontextprotocol.io';
const OFFICIAL = 'io.modelcontextprotocol.registry/official';
const TIMEOUT_MS = 8_000;
const MAX = 8;
// 这几个命名空间是替别人登记的，域名说明不了服务是谁的。对得上也只说明是这个域名的主人登记的，不等于是那个牌子的官方，所以只用来排序。
const RESELLERS = ['io.github', 'com.pulsemcp', 'ai.smithery'];
// 登记名最后一段常是这种通用词，说明不了是谁。
const PLAIN = new Set(['mcp', 'server', 'mcp-server', 'remote', 'api']);

const answer = z.object({ servers: z.array(z.object({
  server: z.object({ name: z.string(), title: z.string().optional(), description: z.string().default(''),
    remotes: z.array(z.object({ url: z.string(), headers: z.array(z.object({ isRequired: z.boolean().optional() })).optional() })).default([]) }),
  _meta: z.object({ [OFFICIAL]: z.object({ status: z.string() }).optional() }),
})) });

const ownDomain = (name: string, host: string) => {
  const space = name.split('/')[0] as string;
  if (RESELLERS.some((r) => space === r || space.startsWith(`${r}.`))) return false;
  const domain = space.split('.').reverse().join('.');
  return host === domain || host.endsWith(`.${domain}`);
};
const nameOf = (name: string) => {
  const parts = name.split(/[./]/);
  return parts.findLast((p) => !PLAIN.has(p.toLowerCase())) ?? name;
};

/** skip：目录里有的、已经连着的主机。取不到就抛。 */
export async function searchRegistry(q: string, skip: Set<string>, base = REGISTRY): Promise<McpFound[]> {
  const url = new URL('/v0.1/servers', base);
  url.search = new URLSearchParams({ search: q, version: 'latest', limit: '100' }).toString();
  const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const { servers } = answer.parse(await res.json());
  const found = new Map<string, McpFound & { own: boolean }>();
  for (const { server, _meta } of servers) {
    if (_meta[OFFICIAL]?.status !== 'active') continue;
    const remote = server.remotes.find((r) => r.url.startsWith('https://') && !r.url.includes('{') && !r.headers?.some((h) => h.isRequired));
    if (!remote) continue;
    const { host } = new URL(remote.url);
    if (skip.has(host) || found.has(remote.url)) continue;
    found.set(remote.url, { name: server.title ?? nameOf(server.name), blurb: server.description, host, url: new URL(remote.url).href, own: ownDomain(server.name, host) });
  }
  const rank = (f: McpFound & { own: boolean }) => (f.own ? 0 : 2) + (f.name.toLowerCase().includes(q.toLowerCase()) ? 0 : 1);
  return [...found.values()].sort((a, b) => rank(a) - rank(b)).slice(0, MAX).map(({ name, blurb, host, url }) => ({ name, blurb, host, url }));
}
