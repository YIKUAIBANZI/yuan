import { useEffect, useState } from 'react';
import type { Brain } from './brain.tsx';

export function RefreshClaude({ refresh, menu }: { refresh: Brain['refreshClaude']; menu?: boolean }) {
  const [state, setState] = useState<string | null>(null);
  useEffect(() => {
    if (state !== '已刷新') return;
    const timer = setTimeout(() => setState(null), 3000);
    return () => clearTimeout(timer);
  }, [state]);
  const busy = state === '刷新中…';
  const run = async () => {
    setState('刷新中…');
    setState(await refresh().catch(() => '刷新失败，请重试') ?? '已刷新');
  };
  return <>
    <button className={menu ? 'menu-item' : 'link-btn'} type="button" role={menu ? 'menuitem' : undefined}
      disabled={busy} onClick={() => void run()}>{busy ? state : '刷新模型列表'}</button>
    {!busy && state && <span className={state === '已刷新' ? 'prov-note' : 'form-error'} role="status">{state}</span>}
  </>;
}
