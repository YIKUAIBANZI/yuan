import { useEffect, type RefObject } from 'react';

// 这次打开看板已经报过的轮；刷新后重报由 core 去重。
const reported = new Set<string>();

/** 主人真看到的字才算注意力：元的话进了视口、窗口在前台时，按轮报一次字数。 */
export function useViewReport(log: RefObject<HTMLElement | null>, send: (path: string, init?: RequestInit) => Promise<Response>, messages: unknown): void {
  useEffect(() => {
    const root = log.current;
    if (!root) return;
    const observer = new IntersectionObserver((entries) => {
      if (document.visibilityState !== 'visible') return;
      for (const entry of entries) {
        const el = entry.target as HTMLElement;
        const turn = el.dataset.viewTurn;
        if (!entry.isIntersecting || !turn) continue;
        observer.unobserve(el);
        if (reported.has(turn)) continue;
        reported.add(turn);
        const chars = [...(el.querySelector('[data-message-text]')?.textContent ?? '')].length;
        void send('/api/attention', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ turn_id: turn, chars }) }).catch(() => undefined);
      }
    }, { root });
    const watch = () => {
      observer.disconnect();
      for (const el of root.querySelectorAll<HTMLElement>('[data-view-turn]')) if (!reported.has(el.dataset.viewTurn ?? '')) observer.observe(el);
    };
    watch();
    // 窗口在后台时进视口的不算；回到前台重新看一遍。
    document.addEventListener('visibilitychange', watch);
    return () => { document.removeEventListener('visibilitychange', watch); observer.disconnect(); };
  }, [log, send, messages]);
}
