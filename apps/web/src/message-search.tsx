import { useEffect, useState } from 'react';
import type { MessageSearchResponse } from '@yuan/shared';
import { getJson } from './get-json.ts';
import { reportLine } from './conclusion.ts';
import { shortTime } from './side-rows.tsx';
import type { BoardRead } from './task-thread.tsx';

export type MessageHit = MessageSearchResponse['hits'][number];

// 停手这么久才去搜，不每个字都问一次 core。
const SETTLE_MS = 200;

/** 聊过的话里搜 q；composing 时先不搜，拼音不是要搜的词。只认最后一次的回音。
 * 新的还没回来时，上一次结果里仍含这个词的先留着，接着打字不闪；settled 是这个词已经搜完。 */
export function useMessageSearch(read: BoardRead, q: string, composing: boolean): { hits: MessageHit[]; settled: boolean } {
  const [found, setFound] = useState<{ q: string; hits: MessageHit[] }>({ q: '', hits: [] });
  useEffect(() => {
    if (q === '') { setFound({ q, hits: [] }); return; }
    if (composing) return;
    let live = true;
    const timer = setTimeout(() => {
      void getJson<MessageSearchResponse>(read, `/api/messages/search?q=${encodeURIComponent(q)}`).then(got => { if (live && got.ok) setFound({ q, hits: got.value.hits }); });
    }, SETTLE_MS);
    return () => { live = false; clearTimeout(timer); };
  }, [read, q, composing]);
  const settled = found.q === q;
  return { hits: settled ? found.hits : found.hits.filter(h => h.snippet.toLowerCase().includes(q)), settled };
}

/** 把命中的词标出来；q 已经转小写。 */
export function marked(text: string, q: string): { text: string; hit: boolean }[] {
  const parts: { text: string; hit: boolean }[] = [];
  const lower = text.toLowerCase();
  let from = 0;
  for (let at = lower.indexOf(q); at >= 0; at = lower.indexOf(q, from)) {
    if (at > from) parts.push({ text: text.slice(from, at), hit: false });
    parts.push({ text: text.slice(at, at + q.length), hit: true });
    from = at + q.length;
  }
  if (from < text.length) parts.push({ text: text.slice(from), hit: false });
  return parts;
}

/** 一条聊过的话：哪条对话、什么时候，下面是谁说的那一句。 */
export function MessageLine({ hit, archived, who, q, titles }: { hit: MessageHit; archived: boolean; who: string; q: string; titles: readonly string[] }) {
  // 汇报换成气泡里那句；换完搜的词不在了，或者只截到半句换不成，就只去掉开头的「1 个任务：」：命中的字要标得出来。
  const says = hit.actor === 'yuan' ? [reportLine(hit.snippet, titles), hit.snippet].map(t => t.replace(/^1 个任务：/, '')) : [];
  const text = says.find(t => t.toLowerCase().includes(q)) ?? hit.snippet;
  return <>
    <span className="side-msg-head"><span className="side-msg-conv">{hit.conv_title}{archived && ' · 已归档'}</span><time dateTime={hit.at}>{shortTime(hit.at)}</time></span>
    <span className="side-msg-text">{who}：{marked(text, q).map((part, i) => part.hit ? <mark key={i}>{part.text}</mark> : part.text)}</span>
  </>;
}
