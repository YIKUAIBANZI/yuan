import { useEffect, useState } from 'react';
import type { Brain } from './brain.tsx';
import { Icon } from './icon.tsx';

/** 重新问一遍 Claude 有哪些型号。menu：输入框的模型菜单里是一项，别处是分组标题右边的一颗图标。 */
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
  const said = !busy && state && <span className="prov-said" data-bad={state === '已刷新' ? undefined : ''} role="status">{state}</span>;
  return menu ? <>
    <button className="menu-item" type="button" role="menuitem" disabled={busy} onClick={() => void run()}>{busy ? state : '刷新模型列表'}</button>{said}
  </> : <>
    {said}<button type="button" className="icon-btn prov-head-btn" aria-label="刷新模型列表" title="刷新模型列表" data-busy={busy ? '' : undefined} disabled={busy} onClick={() => void run()}><Icon name="refresh" /></button>
  </>;
}
