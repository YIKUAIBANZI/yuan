import { bootstrapPaths } from '@yuan/shared';
import type { BootstrapResponse } from '@yuan/shared';
import type { BoardRead } from './task-thread.tsx';

export type Boot = {
  /** 首屏那一次里有这份就回一个等它的响应；不归它管回 null，照常自己去要。 */
  take: (path: string, init: RequestInit | undefined, net: BoardRead) => Promise<Response> | null;
  /** 事件流连上后才去要：快照之后发生的事都在流里，不会漏。 */
  load: (net: BoardRead) => void;
  /** 之后的请求不再用首屏那份：它可能比眼下的旧。已经在等的照常拿到。 */
  end: () => void;
};

/** 首屏要的几份合成一次要：各处照旧各要各的，这里让它们等同一个 /api/bootstrap，各取各的那一份。 */
export function createBoot(conv: string): Boot {
  const paths = bootstrapPaths(conv);
  const keys = new Map(Object.entries(paths).map(([key, path]) => [path, key as keyof BootstrapResponse]));
  let give: (parts: BootstrapResponse) => void = () => undefined;
  const parts = new Promise<BootstrapResponse>(resolve => { give = resolve; });
  let asked = false;
  let ended = false;
  return {
    take: (path, init, net) => {
      const key = keys.get(path);
      if (ended || key === undefined || init?.method !== undefined) return null;
      // 这一份没给（core 那头没读成，或还是没这个接口的旧 core）就单独要。
      return parts.then(all => key in all ? new Response(JSON.stringify(all[key])) : net(path, init));
    },
    load: net => {
      if (asked) return;
      asked = true;
      void net(`/api/bootstrap?conv=${encodeURIComponent(conv)}`)
        .then(async r => r.ok ? await r.json() as BootstrapResponse : {})
        .catch(() => ({}))
        .then(all => { ended = true; give(all); });
    },
    end: () => { ended = true; },
  };
}
