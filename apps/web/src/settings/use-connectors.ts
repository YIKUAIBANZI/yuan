// 连接器的数据和动作。目录和已连接的来自 /api/settings/mcp，网页搜索那两家来自 /api/settings/search，界面上当成一份。
import { useRef, useState } from 'react';
import type { McpAddError, McpAddRequest, McpAddResponse, McpConnectRequest, McpConnectResponse, McpFileRequest, McpResponse, SearchResponse, SearchProvider } from '@yuan/shared';
import { shellOf } from '../shell.ts';
import type { SettingsContext } from './sheet.tsx';
import { UNCONFIRMED, useSettings } from './use-settings.ts';

export const MCP_API = '/api/settings/mcp';
const SEARCH_API = '/api/settings/search';
const of = (id: string) => `${MCP_API}/${encodeURIComponent(id)}`;
/** 目录里的一家；engine 是网页搜索那两家，走自己的接口。 */
export type Service = SearchProvider & { engine?: true };
export type Failed = McpAddError;

/** 打开登录页。离点的那一下太久，浏览器会当弹窗拦掉：回 false，界面上换成一条点得开的链接。 */
function openLogin(url: string): boolean {
  // 壳不给新窗口，把地址交给默认浏览器。
  if (shellOf()) { window.open(url, '_blank', 'noopener'); return true; }
  const tab = window.open('about:blank', '_blank');
  if (!tab) return false;
  tab.opener = null;
  tab.location.href = url;
  return true;
}

const without = <T,>(all: Record<string, T>, key: string): Record<string, T> => Object.fromEntries(Object.entries(all).filter(([k]) => k !== key));

/** 列表和推进来的页各挂一份，两边要对得上：在不在连、等不等登录、为什么没连上，都以 core 说的为准，这里只留 core 没处记的。 */
export function useConnectors(ctx: SettingsContext) {
  const mcp = useSettings<McpResponse>(ctx.read, MCP_API, ctx.stamp);
  const search = useSettings<SearchResponse>(ctx.read, SEARCH_API, ctx.stamp);
  const servers = mcp.data?.servers ?? [];
  // 目录里的每一项，连同「再登录一个账号」的那几个位置：动作和状态是一套。
  const items: Service[] = [...mcp.data?.catalog ?? [], ...(search.data?.providers ?? []).map(p => ({ ...p, engine: true as const }))];
  const server = (id: string) => servers.find(s => s.name === id);
  const service = (id: string) => items.find(s => s.id === id);
  const stateOf = (id: string) => `${server(id)?.state} ${service(id)?.state}`;

  // 点了还没收到回话的。
  const [sent, setSent] = useState<string[]>([]);
  // 没收到回话、网页搜索那两家、贴进来的链接：这几句 core 没处记。那一家的状态一变就不算数了。
  const [notes, setNotes] = useState<Record<string, { text: string; at: string }>>({});
  // 被浏览器拦下的登录页：还在等登录时才有用。
  const [blocked, setBlocked] = useState<Record<string, string>>({});
  const turns = useRef<Record<string, number>>({});

  /** 对一家做一件事，回没成的那句。连到一半又点了别的，前一件的结果就不算了。 */
  const during = async (id: string, act: () => Promise<string | null>): Promise<string | null> => {
    const turn = turns.current[id] = (turns.current[id] ?? 0) + 1;
    setSent(list => [...list.filter(k => k !== id), id]); setNotes(all => without(all, id)); setBlocked(all => without(all, id));
    const failed = await act();
    if (turns.current[id] !== turn) return null;
    setSent(list => list.filter(k => k !== id));
    if (failed !== null) setNotes(all => ({ ...all, [id]: { text: failed, at: stateOf(id) } }));
    return failed;
  };
  const post = async <T extends McpConnectResponse>(path: string, body: McpConnectRequest | McpAddRequest): Promise<T | Failed> => {
    const response = await ctx.read(path, { method: 'POST', body: JSON.stringify({ ...body, ...(shellOf() && { app: true }) }) }).catch(() => null);
    if (response === null) return { error: UNCONFIRMED };
    const json = await response.json() as T | Failed;
    // 没连成的原因 core 记在那一行上：先拿回来再停转圈，中间不闪一下旧样子。
    if ('error' in json) { await mcp.reload(); return json; }
    mcp.set(json);
    return json;
  };
  const login = (id: string, url: string | undefined) => { if (url && !openLogin(url)) setBlocked(all => ({ ...all, [id]: url })); };

  return {
    ready: mcp.data !== null && (search.data !== null || search.failed), failed: mcp.failed,
    servers, services: items.filter(s => s.accountOf === undefined), modes: mcp.data?.modes ?? [], hint: mcp.data?.hint ?? '',
    /** 目录里的一项，连同再登录一个账号用的那几项（McpServerView 的 another）。 */
    item: (id: string | undefined) => items.find(s => s.id === id),
    busy: (id: string) => sent.includes(id) || server(id)?.state === 'connecting' || service(id)?.state === 'connecting',
    why: (id: string): string | null => server(id)?.why ?? service(id)?.why ?? (notes[id]?.at === stateOf(id) ? notes[id].text : null),
    login: (id: string): string | undefined => server(id)?.pending || service(id)?.state === 'pending' ? blocked[id] : undefined,
    /** 连一家：目录里的，或已经加上、暂停了、要重新登录的。回没连上的那句；连上了或去登录了回 null。 */
    connect: (id: string, values?: Record<string, string>) => during(id, async () => {
      if (service(id)?.engine) return search.send(`${SEARCH_API}/${id}`, 'PUT', values);
      const r = await post<McpConnectResponse>(`${of(id)}/connect`, values ? { values } : {});
      if ('error' in r) return r.error;
      login(id, r.url);
      return null;
    }),
    /** 开始等主人把那个文件下载下来；text 是他自己选的那个。读得出来，登录页由 core 打开。 */
    file: (id: string, text?: string) => during(id, () => mcp.send(`${of(id)}/file`, 'POST',
      { ...(text !== undefined && { text }), ...(shellOf() && { app: true as const }) } satisfies McpFileRequest)),
    /** 不等了：登录页作废，回到还没连的样子。 */
    cancel: (id: string) => during(id, () => mcp.send(`${of(id)}/connect`, 'DELETE')),
    /** 自己加：链接、命令、JSON。key 是界面上那一处的名字，忙和报错挂在它下面；登录归加上的那一台。 */
    add: async (key: string, body: McpAddRequest): Promise<McpAddResponse | Failed> => {
      let r: McpAddResponse | Failed = { error: UNCONFIRMED };
      await during(key, async () => {
        r = await post<McpAddResponse>(MCP_API, body);
        if ('error' in r) return r.error;
        if (r.added[0] !== undefined) login(r.added[0], r.url);
        return null;
      });
      return r;
    },
    pause: (id: string) => during(id, () => mcp.send(`${of(id)}/disconnect`, 'POST')),
    remove: (id: string) => during(id, () => service(id)?.engine ? search.send(`${SEARCH_API}/${id}`, 'DELETE') : mcp.send(of(id), 'DELETE')),
    setMode: (id: string, tools: string[], mode: McpResponse['modes'][number]['id']) => mcp.send(`${of(id)}/tools`, 'PUT', { tools, mode }),
  };
}
export type Connectors = ReturnType<typeof useConnectors>;
