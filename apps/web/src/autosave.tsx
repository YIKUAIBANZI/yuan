import { useCallback, useEffect, useRef, useState } from 'react';

export type SaveStatus = 'idle' | 'saving' | 'saved' | 'failed';
export type SaveResult = 'ok' | 'failed' | 'conflict';

/** 停手 800ms（用 hold 时不等停手）或失焦立即存；「已保存」2 秒后淡掉。同一时刻只有一次在存，存的过程中又改了就接着存。 */
export function useAutosave(save: (text: string) => Promise<SaveResult>) {
  const [status, setStatus] = useState<SaveStatus>('idle');
  const latest = useRef<string | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const fade = useRef<number | undefined>(undefined);
  const busy = useRef(false);
  const gen = useRef(0);
  const saveRef = useRef(save);
  saveRef.current = save;

  const run = useCallback(async () => {
    if (busy.current || latest.current === null) return;
    const text = latest.current;
    const mine = gen.current;
    busy.current = true;
    setStatus('saving');
    // 断网抛错也算没存上：不然 busy 永远不放，这个编辑器再也存不了。
    const result = await saveRef.current(text).catch((): SaveResult => 'failed');
    busy.current = false;
    // 存的过程中被 reset 了：这次的结果不算，reset 之后又改的接着存。
    if (mine !== gen.current) { void run(); return; }
    if (latest.current === text) latest.current = null;
    if (result === 'failed') { setStatus('failed'); return; }
    if (result === 'conflict') { setStatus('idle'); return; }
    if (latest.current !== null) { void run(); return; }
    setStatus('saved');
    window.clearTimeout(fade.current);
    fade.current = window.setTimeout(() => setStatus('idle'), 2000);
  }, []);

  const change = useCallback((text: string) => {
    latest.current = text;
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => void run(), 800);
  }, [run]);
  // 只记下要存的，不起计时：等失焦或离开这页才存。
  const hold = useCallback((text: string) => { latest.current = text; }, []);
  const flush = useCallback(() => { window.clearTimeout(timer.current); void run(); }, [run]);
  // 失败后重试：存的是最后一次没存上的内容。
  const retry = useCallback((text: string) => { latest.current = text; void run(); }, [run]);
  // 改用别处的版本：没存的、等着存的都作废，不然旧草稿会按新底子盖上去。
  const reset = useCallback(() => { gen.current++; latest.current = null; window.clearTimeout(timer.current); setStatus('idle'); }, []);
  // 离开这一页时还有没存的（刚敲完就按了 Esc），补存一次，不丢字。
  useEffect(() => () => { window.clearTimeout(timer.current); window.clearTimeout(fade.current); void run(); }, [run]);
  return { status, change, hold, flush, retry, reset };
}

export function SaveState({ status, onRetry }: { status: SaveStatus; onRetry: () => void }) {
  return <span className="save-state" role="status" aria-label="保存状态" data-status={status}>
    {status === 'saving' && <><i className="pulse-ring" aria-hidden="true" />保存中</>}
    {status === 'saved' && '已保存'}
    {status === 'failed' && <><span className="save-bad">没保存上</span><button type="button" className="link-btn" onClick={onRetry}>重试</button></>}
  </span>;
}
