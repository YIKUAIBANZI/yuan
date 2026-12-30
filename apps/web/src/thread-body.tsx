import { useRef } from 'react';
import type { ReactNode } from 'react';
import { useHoldPlace } from './hold-place.ts';

/** 右栏一页里滚动的那一框，没有贴底一说。要跟着底走的（任务详情、接力群）自己接 useHoldPlace，同一框不挂两份。 */
export function ThreadBody({ children }: { children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  useHoldPlace(box, () => false, useRef(0));
  return <div className="thread-body" ref={box}>{children}</div>;
}
