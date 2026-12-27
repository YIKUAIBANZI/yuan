// 设置 → 通用 → 语音输入：麦克风和语音识别两项系统权限。只有 Mac 壳里有；没给的当场去要，授完自己变。
import { useCallback, useEffect, useState } from 'react';
import type { SpeechPermission, SpeechPermissionCommand } from '@yuan/shared';
import { speechBridge } from '../speech.ts';
import { Group, Why } from './parts.tsx';

// 主人去系统设置里点授权，回来不用刷新。
const RECHECK_MS = 2000;
export const SPEECH_LABEL = '语音输入';

export function SpeechPermissions() {
  const [bridge] = useState(speechBridge);
  const [rows, setRows] = useState<SpeechPermission[]>([]);
  const [why, setWhy] = useState<string | null>(null);
  const ask = useCallback((command: SpeechPermissionCommand) => {
    void bridge?.postMessage(command).then(r => { setRows(r as SpeechPermission[]); setWhy(null); }, (e: unknown) => setWhy(e instanceof Error ? e.message : String(e)));
  }, [bridge]);
  const waiting = rows.some(p => !p.granted);
  useEffect(() => { ask({ op: 'permissions' }); }, [ask]);
  useEffect(() => {
    if (!waiting) return;
    const timer = window.setInterval(() => ask({ op: 'permissions' }), RECHECK_MS);
    return () => window.clearInterval(timer);
  }, [waiting, ask]);
  if (!bridge || rows.length === 0) return null;
  return <>
    <Group title={SPEECH_LABEL} setting="speech">
      <ul className="set-rows">
        {rows.map(p => <li key={p.id} className="set-row" data-permission={p.id}>
          <i className="set-dot" data-tone={p.granted ? 'ok' : 'warn'} aria-hidden="true" />
          <span className="set-row-label">{p.label}</span>
          <span className="set-row-value">{p.state}</span>
          {p.action && <button type="button" className="btn btn-soft" onClick={() => ask({ op: 'grant', permission: p.id })}>{p.action}</button>}
        </li>)}
      </ul>
    </Group>
    <Why text={why} />
  </>;
}
