// 设置 → 通用 → 通知：只有 Mac 壳里有。系统那边被拒了，这里开着也发不出来，就把去改的地方摆出来。
import { useCallback, useEffect, useState } from 'react';
import type { NoticePermission } from '@yuan/shared';
import { noticeBridge, noticeState, noticesOn, setNoticesOn } from '../notices.ts';
import { Switch } from './parts.tsx';

export const NOTICES_LABEL = '通知';
// 主人去系统设置里打开，回来不用刷新。
const RECHECK_MS = 2000;

export function NoticesRow() {
  const [bridge] = useState(noticeBridge);
  const [on, setOn] = useState(noticesOn);
  const [permission, setPermission] = useState<NoticePermission | null>(null);
  const check = useCallback(() => { if (bridge) void noticeState(bridge).then(setPermission); }, [bridge]);
  useEffect(check, [check]);
  const denied = on && permission === 'denied';
  useEffect(() => {
    if (!denied) return;
    const timer = window.setInterval(check, RECHECK_MS);
    return () => window.clearInterval(timer);
  }, [denied, check]);
  if (!bridge) return null;
  return <div className="settings-row" data-setting="notices">
    <label className="settings-label" htmlFor="notices-on">{NOTICES_LABEL}</label>
    <span className="settings-notices">
      {denied && <>
        <span className="set-row-value">未获系统授权</span>
        <button type="button" className="btn btn-soft" onClick={() => void bridge.postMessage({ op: 'settings' })}>打开系统设置</button>
      </>}
      <Switch id="notices-on" on={on} onToggle={() => { setNoticesOn(!on); setOn(!on); }} />
    </span>
  </div>;
}
