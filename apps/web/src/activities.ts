import { useCallback, useEffect, useRef, useState } from 'react';
import type { ActivitiesResponse, ActivityItem } from '@yuan/shared';
import { getJson } from './get-json.ts';
import type { BoardRead } from './task-thread.tsx';

type Change = { conv: string } | 'unknown' | 'forgotten';
const listeners = new Set<(change: Change) => void>();
/** 事件流说哪条对话的活动变了；重连、派出去的活动了、忘掉过东西时不知道是哪条，开着的都重读。 */
export function activitiesChanged(change: Change): void { for (const listener of listeners) listener(change); }
export function useActivitiesChanged(run: (change: Change) => void): void {
  const call = useRef(run);
  useEffect(() => { call.current = run; });
  useEffect(() => {
    const listener = (change: Change) => call.current(change);
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }, []);
}

/** 读到的那几页。stuck：更早的那页没读出来，等主人点重试。 */
export type ActivityPages = ActivitiesResponse & { stuck: boolean };

const byTime = (items: ActivityItem[]) => items.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));

/** 重读的第一页并进已经取到的几页。第一页管着的那段时间以它为准：它没有的就是不在了。 */
export function freshen(old: ActivityPages | null, page: ActivitiesResponse): ActivityPages {
  const last = page.items.at(-1);
  if (!old || page.next === null || !last) return { ...page, stuck: false };
  const fresh = new Map(page.items.map(i => [i.id, i]));
  const rest = old.items.filter(i => !fresh.has(i.id) && Date.parse(i.at) < Date.parse(last.at));
  // 断太久，新的一页和手上的接不上：从这一页重新往下取，免得中间空一段。
  if (rest.length === 0 || !old.items.some(i => fresh.get(i.id)?.at === i.at)) return { ...page, stuck: false };
  return { items: byTime([...page.items, ...rest]), next: old.next, marked: page.marked, stuck: false };
}

function append(old: ActivityPages, page: ActivitiesResponse): ActivityPages {
  const have = new Set(old.items.map(i => i.id));
  return { ...old, items: byTime([...old.items, ...page.items.filter(i => !have.has(i.id))]), next: page.next, stuck: false };
}

export type Activities = { pages: ActivityPages | 'loading' | 'failed'; reload: () => void; older: () => void };

/** 某条对话（元的主线或 bot 的）的活动。读到的按对话留着：换过去、退回来先照它画，焦点和滚动才有地方落。 */
export function useActivities(read: BoardRead, conv: string, wanted: boolean): Activities {
  const [kept, setKept] = useState<Record<string, ActivityPages | 'failed'>>({});
  const seq = useRef(0);
  const get = useCallback(async (before?: string) => {
    const query = new URLSearchParams({ conv, ...before !== undefined && { before } });
    // 断网和读不出是一回事：都画成「读不出来」。
    const got = await getJson<ActivitiesResponse>(read, `/api/activities?${query}`);
    return got.ok ? got.value : null;
  }, [read, conv]);
  const reload = useCallback(() => {
    const mine = ++seq.current;
    void get().then(page => {
      if (mine !== seq.current) return;
      setKept(all => {
        const old = all[conv];
        return { ...all, [conv]: page ? freshen(typeof old === 'object' ? old : null, page) : old ?? 'failed' };
      });
    });
  }, [get, conv]);
  useEffect(() => { if (wanted) reload(); }, [wanted, reload]);
  useActivitiesChanged(change => {
    // 忘掉的可能在取过的旧页里，重读第一页盖不到：全扔了重来。
    if (change === 'forgotten') setKept({});
    if (wanted && (typeof change === 'string' || change.conv === conv)) reload();
  });

  const pages = kept[conv] ?? 'loading';
  const older = () => {
    if (typeof pages !== 'object' || pages.next === null) return;
    const before = pages.next;
    void get(before).then(page => setKept(all => {
      const now = all[conv];
      if (typeof now !== 'object' || now.next !== before) return all;
      return { ...all, [conv]: page ? append(now, page) : { ...now, stuck: true } };
    }));
  };
  return { pages, reload, older };
}
