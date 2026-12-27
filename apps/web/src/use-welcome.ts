// 第一次用的几步走到哪了。界面在 welcome.tsx，单独成包：聊过的人用不到。
import { useEffect, useState } from 'react';
import type { WelcomeResponse, WelcomeStep } from '@yuan/shared';
import { command, type BoardRead } from './task-thread.tsx';

type Shown = Extract<WelcomeResponse, { show: true }>;
/** next 去下一步，最后一步之后就是走完；end 是后面的都不走了。 */
export type WelcomeAt = Shown & { next: () => void; end: () => void };

/** blank：主对话拉到了、一句话都没有。老用户不满足，就一次也不问 core。 */
export function useWelcome(read: BoardRead, blank: boolean): WelcomeAt | null {
  const [at, setAt] = useState<Shown | null>(null);
  useEffect(() => {
    if (!blank) { setAt(null); return; }
    let live = true;
    void read('/api/welcome').then(async r => {
      if (!r.ok) return;
      const next = await r.json() as WelcomeResponse;
      if (live) setAt(next.show ? next : null);
    });
    return () => { live = false; };
  }, [read, blank]);
  if (!at) return null;
  const go = (step: WelcomeStep | 'done') => {
    setAt(step === 'done' ? null : { ...at, step });
    // 没记上也不拦人：下次打开从上一步接着来。
    void command(read, '/api/welcome', { step }).catch(() => undefined);
  };
  return { ...at, next: () => go(at.steps[at.steps.indexOf(at.step) + 1] ?? 'done'), end: () => go('done') };
}
