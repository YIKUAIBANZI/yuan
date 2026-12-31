import { useCallback, useRef, useState } from 'react';
import { MAIN_CONV } from '@yuan/shared';
import type { ConversationPatch, ConversationView, ConversationsResponse, NewConversation } from '@yuan/shared';
import { reportLine } from './conclusion.ts';
import { ownWords } from './quote-body.ts';
import type { BoardRead } from './task-thread.tsx';
import { readLocal, writeLocal } from './ui-state.ts';

const SEEN_KEY = 'yuan.conv-seen';
const FOLD_KEY = 'yuan.conv-folded';
const isStrings = (v: unknown): v is Record<string, string> => typeof v === 'object' && v !== null && !Array.isArray(v) && Object.values(v).every(x => typeof x === 'string');
const isIds = (v: unknown): v is string[] => Array.isArray(v) && v.every(x => typeof x === 'string');
const byPosition = (a: ConversationView, b: ConversationView) => a.position - b.position;

// bot 的对话永远在上区，和固定的直连对话一起按 position 排。
const inTop = (c: ConversationView) => c.kind === 'bot' || (c.kind === 'agent' && c.pinned);

/** 左栏的摆法：上区是 bot 和固定的直连对话，下区是没固定的；旁聊按挂在谁下面分。 */
export function layout(list: readonly ConversationView[]) {
  const sides = new Map<string, ConversationView[]>();
  for (const c of list.filter(c => c.kind === 'side').sort(byPosition)) if (c.parent !== null) sides.set(c.parent, [...sides.get(c.parent) ?? [], c]);
  return { top: list.filter(inTop).sort(byPosition), bottom: list.filter(c => c.kind === 'agent' && !c.pinned).sort(byPosition), sides };
}

/** 摆好之后要改哪几条：bot 只在上区里换次序，往下区放不动。 */
export function placeChanges(list: readonly ConversationView[], id: string, pinned: boolean, index: number): [string, ConversationPatch][] {
  const moved = list.find(c => c.id === id);
  if (!moved || (moved.kind === 'bot' && !pinned)) return [];
  const zone = list.filter(c => c.id !== id && (pinned ? inTop(c) : c.kind === 'agent' && !c.pinned)).sort(byPosition);
  zone.splice(index, 0, moved);
  return zone.flatMap((c, i): [string, ConversationPatch][] => {
    const p: ConversationPatch = { ...(c.position !== i && { position: i }), ...(c.pinned !== pinned && { pinned }) };
    return Object.keys(p).length > 0 ? [[c.id, p]] : [];
  });
}

/** 没起名的：旁聊叫「新旁聊」，直连对话叫那一家的名字；bot 的对话 title 就是它的名字。 */
export const convTitle = (c: ConversationView) => c.title || (c.kind === 'side' ? '新旁聊' : c.agent?.label ?? '');
export const folderName = (cwd: string) => cwd.replace(/\/+$/, '').split('/').at(-1) ?? cwd;

/** 左栏从上往下看得见的那几条（折起来的旁聊不算）：⌘1…9 按这个数。 */
export function visibleOrder(list: readonly ConversationView[], folded: (id: string) => boolean) {
  const { top, bottom, sides } = layout(list);
  return [MAIN_CONV, ...top.map(c => c.id), ...bottom.map(c => c.id)].flatMap(id => [id, ...folded(id) ? [] : (sides.get(id) ?? []).map(c => c.id)]);
}

export type Conversations = ReturnType<typeof useConversations>;

/** 对话列表。旧 core 没有这个接口（404）时是 'missing'：左栏只剩元一行。titles 是手上的任务名：最后一句是汇报时，换成和气泡里同一句；是主人的就不带引用。 */
export function useConversations(read: BoardRead, titles: readonly string[] = []) {
  const [data, setData] = useState<ConversationsResponse | 'missing' | null>(null);
  // 每条看到哪句为止（最后一句的时间）；第一次见到的一条，眼前已有的都算看过。
  const [seen, setSeen] = useState<Record<string, string>>(readLocal(SEEN_KEY, {}, isStrings));
  const [folded, setFolded] = useState<string[]>(readLocal(FOLD_KEY, [], isIds));
  // 在路上的写有几批、落定过几批：和本地改动重叠的列表可能是 core 收到改动前读的，盖上去那一行会在两区间跳。
  const writing = useRef(0);
  const settled = useRef(0);

  const refresh = useCallback(async () => {
    const stamp = settled.current;
    const r = await read('/api/conversations');
    if (r.status === 404) { setData('missing'); return; }
    if (!r.ok) return;
    const body = await r.json() as ConversationsResponse;
    if (!Array.isArray(body.conversations)) { setData('missing'); return; }
    if (writing.current > 0 || settled.current !== stamp) return;
    setData(body);
    setSeen(s => {
      const fresh = body.conversations.filter(c => !(c.id in s));
      if (fresh.length === 0) return s;
      const next = { ...s, ...Object.fromEntries(fresh.map(c => [c.id, c.last?.at ?? ''])) };
      writeLocal(SEEN_KEY, next);
      return next;
    });
  }, [read]);

  const list = typeof data === 'object' && data !== null ? data.conversations.map(c => c.last ? { ...c, last: { ...c.last, text: c.last.mine ? ownWords(c.last.text) : reportLine(c.last.text, titles) } } : c) : [];
  const edit = (update: (list: ConversationView[]) => ConversationView[]) => setData(d => typeof d === 'object' && d !== null ? { ...d, conversations: update(d.conversations) } : d);
  const send = async (path: string, method: string, body?: unknown) => {
    const r = await read(path, { method, ...(body !== undefined && { body: JSON.stringify(body) }) }).catch(() => { throw new Error('修改失败，未连接到元'); });
    if (r.ok) return r;
    const said = (await r.json().catch(() => null) as { error?: string } | null)?.error;
    throw new Error(said ?? `修改失败（${r.status}）`);
  };
  const at = (id: string) => `/api/conversations/${encodeURIComponent(id)}`;
  // 先照改完的样子摆；落定后重读一次对齐 core，没收的就此回到原样，再把它那句话抛出去。
  const patchMany = async (changes: [string, ConversationPatch][]) => {
    writing.current += 1;
    const before = new Map(list.map(c => [c.id, c]));
    edit(l => l.map(c => {
      const p = changes.find(([id]) => id === c.id)?.[1];
      if (!p) return c;
      // 型号和档位挂在 agent 底下。
      const { model, effort, ...rest } = p;
      const agent = c.agent && { ...c.agent, ...(model !== undefined && { model }), ...(effort !== undefined && { effort }) };
      return { ...c, ...rest, ...(agent && { agent }) };
    }));
    const results = await Promise.allSettled(changes.map(([id, p]) => send(at(id), 'PATCH', p)));
    writing.current -= 1;
    settled.current += 1;
    // 没收的先就地放回原样：连不上时下面那次重读也读不到。
    const refused = new Set(changes.flatMap(([id], i) => results[i]?.status === 'rejected' ? [id] : []));
    if (refused.size > 0) edit(l => l.map(c => refused.has(c.id) ? before.get(c.id) ?? c : c));
    if (writing.current === 0) await refresh().catch(() => undefined);
    const failed = results.find(r => r.status === 'rejected');
    if (failed) throw failed.reason;
  };

  return {
    /** null 是还没读到；'missing' 是旧 core。 */
    ready: data !== null && data !== 'missing',
    missing: data === 'missing',
    list,
    agents: typeof data === 'object' && data !== null ? data.agents : [],
    refresh,
    find: (id: string) => list.find(c => c.id === id) ?? null,
    unread: (c: ConversationView, current: string) => c.id !== current && c.id !== MAIN_CONV && c.last !== null && c.last.at > (seen[c.id] ?? ''),
    markSeen: (id: string, at: string) => setSeen(s => { if ((s[id] ?? '') >= at) return s; const next = { ...s, [id]: at }; writeLocal(SEEN_KEY, next); return next; }),
    folded: (id: string) => folded.includes(id),
    fold: (id: string, on: boolean) => setFolded(f => { const next = on ? [...f.filter(x => x !== id), id] : f.filter(x => x !== id); writeLocal(FOLD_KEY, next); return next; }),
    create: async (body: NewConversation): Promise<ConversationView> => {
      const view = await (await send('/api/conversations', 'POST', body)).json() as ConversationView;
      edit(l => l.some(c => c.id === view.id) ? l : [...l, view]);
      setSeen(s => { const next = { ...s, [view.id]: view.last?.at ?? '' }; writeLocal(SEEN_KEY, next); return next; });
      return view;
    },
    patch: (id: string, p: ConversationPatch) => patchMany([[id, p]]),
    archive: async (id: string) => {
      // 归档 bot 的对话就是让 bot 退役，它的对话由 core 一起归档。
      const view = list.find(c => c.id === id);
      await send(view?.kind === 'bot' && view.bot ? `/api/bots/${encodeURIComponent(view.bot.id)}/retire` : `${at(id)}/archive`, 'POST');
      edit(l => l.filter(c => c.id !== id && c.parent !== id));
    },
    /** 把一条直连对话或 bot 放到上区或下区的第 index 位：那一区重新编号，只发变了的。 */
    place: (id: string, pinned: boolean, index: number) => {
      const changes = placeChanges(list, id, pinned, index);
      return changes.length > 0 ? patchMany(changes) : Promise.resolve();
    },
  };
}
