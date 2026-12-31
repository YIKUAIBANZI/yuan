import { useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';

export type Synced<T> = {
  /** 推来的一条改动。 */
  push: Dispatch<SetStateAction<T>>;
  /** 整份读回来换上；load 回 null 是没读到，不动。 */
  pull: (load: () => Promise<T | null>) => Promise<void>;
};

/**
 * 同一份数据有两条路来：整份读和事件逐条推，谁先到不一定，推来的又不都带版本号。
 * 所以读的路上推来的改动，读回来后照原样再盖一遍（事件按序到，最后一条说了算）；先发的读晚到就不要了。
 */
export function synced<T>(set: Dispatch<SetStateAction<T>>): Synced<T> {
  let issued = 0;
  let applied = 0;
  const flying = new Set<SetStateAction<T>[]>();
  const apply = (now: T, change: SetStateAction<T>) => typeof change === 'function' ? (change as (now: T) => T)(now) : change;
  return {
    push: change => { for (const heard of flying) heard.push(change); set(change); },
    pull: async load => {
      const seq = ++issued;
      const heard: SetStateAction<T>[] = [];
      flying.add(heard);
      try {
        const got = await load();
        if (got === null || seq < applied) return;
        applied = seq;
        set(heard.reduce(apply, got));
      } finally { flying.delete(heard); }
    },
  };
}

export function useSynced<T>(initial: T): readonly [T, Synced<T>] {
  const [value, set] = useState(initial);
  const [sync] = useState(() => synced(set));
  return [value, sync];
}
