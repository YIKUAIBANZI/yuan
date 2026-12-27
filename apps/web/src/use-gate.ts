import { useCallback, useEffect, useState } from 'react';
import type { PairInfo } from '@yuan/shared';
import { RECONNECT_DELAY_MS } from './use-stream.ts';

// yuan open 和桌面端把一次性码带在 # 后面。
const PAIR_HASH = /^#pair=([0-9A-Za-z-]+)$/;

/** 门口：问 core 配没配对，带着码就配；连不上隔一会儿再问。 */
export function useGate() {
  // null 表示还没问到 core，不猜配对状态。未配对时看板不挂载，不发读请求，也不建 SSE。
  const [paired, setPaired] = useState<boolean | null>(null);
  const [unreachable, setUnreachable] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const unpair = useCallback(() => { setPaired(false); }, []);
  const inside = paired === true;

  useEffect(() => {
    if (inside) return;
    let live = true;
    let busy = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // 桌面端看 <html data-locked> 的变动：锁着就换码重载，进来了就清零重试次数。
    // 先设再删，新载入的页面进来时也留下一条变动。
    const settle = (ok: boolean) => {
      document.documentElement.setAttribute('data-locked', '');
      if (ok) document.documentElement.removeAttribute('data-locked');
      setUnreachable(false);
      setPaired(ok);
    };
    const probe = async () => {
      if (busy) return;
      busy = true;
      clearTimeout(timer);
      try {
        const code = PAIR_HASH.exec(location.hash)?.[1];
        const session = await fetch('/api/session');
        if (session.ok || session.status === 401) {
          // 码只用一次：问到答案就从地址栏和历史里抹掉。
          if (code !== undefined) history.replaceState(null, '', location.pathname + location.search);
          const ok = session.ok || (code !== undefined && (await fetch('/api/pair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) })).ok);
          if (!ok) {
            // 没这个接口的旧 core 不给命令，门口就只有图标。
            const pair = await fetch('/api/pair');
            if (pair.ok && live) setOpen((await pair.json() as PairInfo).open);
          }
          if (live) settle(ok);
          return;
        }
      } catch {
        // 连不上：下面重试。
      } finally {
        busy = false;
      }
      if (!live) return;
      setUnreachable(true);
      timer = setTimeout(() => { void probe(); }, RECONNECT_DELAY_MS);
    };
    // 停在门外时，回到窗口、换了地址（桌面端或 yuan open 带来新码）就再试一次。
    const again = () => { void probe(); };
    const shown = () => { if (document.visibilityState === 'visible') void probe(); };
    window.addEventListener('focus', again);
    window.addEventListener('hashchange', again);
    document.addEventListener('visibilitychange', shown);
    void probe();
    return () => {
      live = false;
      clearTimeout(timer);
      window.removeEventListener('focus', again);
      window.removeEventListener('hashchange', again);
      document.removeEventListener('visibilitychange', shown);
    };
  }, [inside]);

  return { paired, unreachable, open, unpair };
}
