// 元在聊天里替你改了设置：那句回话下面留一行，写改了什么，带「撤销」。
import { useCallback, useEffect, useState } from 'react';
import type { SettingChangeView, SettingChangesResponse } from '@yuan/shared';
import { getJson } from '../get-json.ts';
import { Why } from './parts.tsx';
import { tryWrite } from './use-settings.ts';

type Read = (path: string, init?: RequestInit) => Promise<Response>;

const API = '/api/settings/changes';

/** stamp 变了重拉（元在聊天里又改了设置）。 */
export function useSettingChanges(read: Read, stamp: number) {
  const [changes, setChanges] = useState<SettingChangeView[]>([]);
  const pull = useCallback(() => void getJson<SettingChangesResponse>(read, API).then(got => { if (got.ok) setChanges(got.value.changes); }), [read]);
  useEffect(pull, [pull, stamp]);
  // 撤没撤成都重拉一次，以 core 那份为准。
  return { changes, undo: async (id: number) => { const why = await tryWrite(read, `${API}/${id}/undo`, 'POST'); pull(); return why; } };
}

export function SettingChanges({ changes, onUndo }: { changes: SettingChangeView[]; onUndo: (id: number) => Promise<string | null> }) {
  const [refused, setRefused] = useState<{ id: number; why: string } | null>(null);
  if (!changes.length) return null;
  const undo = async (id: number) => { setRefused(null); const why = await onUndo(id); if (why !== null) setRefused({ id, why }); };
  return <ul className="set-changes" aria-label="元改的设置">
    {changes.map(c => <li key={c.id} className="set-change" data-change={c.id} data-undone={c.undone ? '' : undefined}>
      <span>{c.text}</span>
      {c.undone ? <span className="set-change-word">已撤销</span> : <button type="button" className="link-btn" onClick={() => void undo(c.id)}>撤销</button>}
      {!c.undone && refused?.id === c.id && <Why text={refused.why} />}
    </li>)}
  </ul>;
}
