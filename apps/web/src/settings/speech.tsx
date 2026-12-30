// 设置 → 通用 → 语音输入：麦克风和语音识别两项系统权限。只有 Mac 壳里有，只列没给的，当场去要；都给了这一组就没有了。
import { useCallback, useEffect, useState } from 'react';
import type { SpeechPermission, SpeechPermissionCommand } from '@yuan/shared';
import { speechBridge } from '../speech.ts';
import { Group, Row, Why } from './parts.tsx';

// 主人去系统设置里点授权，回来不用刷新。
const RECHECK_MS = 2000;
const LABEL = '语音输入';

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
  if (!waiting) return null;
  return <div>
    <Group title={LABEL}>
      {rows.filter(p => !p.granted).map(p => <Row key={p.id} label={p.label} line={p.state} warn>
        {p.action && <button type="button" className="btn btn-soft" onClick={() => ask({ op: 'grant', permission: p.id })}>{p.action}</button>}
      </Row>)}
    </Group>
    <Why text={why} />
  </div>;
}
