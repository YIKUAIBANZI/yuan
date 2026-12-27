// 元在聊天里替你改了设置：那句回话下面留一行，写改了什么，带「撤销」。
import { useCallback, useEffect, useState } from 'react';
import type { SettingChangeView, SettingChangesResponse } from '@yuan/shared';

type Read = (path: string, init?: RequestInit) => Promise<Response>;

const API = '/api/settings/changes';

/** stamp 变了重拉（元在聊天里又改了设置）；撤销后 core 回整份新列表。 */
export function useSettingChanges(read: Read, stamp: number) {
  const [changes, setChanges] = useState<SettingChangeView[]>([]);
  const take = useCallback(async (r: Response) => { if (r.ok) setChanges((await r.json() as SettingChangesResponse).changes); }, []);
  useEffect(() => { void read(API).then(take); }, [read, take, stamp]);
  return { changes, undo: (id: number) => void read(`${API}/${id}/undo`, { method: 'POST' }).then(take) };
}

export function SettingChanges({ changes, onUndo }: { changes: SettingChangeView[]; onUndo: (id: number) => void }) {
  if (!changes.length) return null;
  return <ul className="set-changes" aria-label="元改的设置">
    {changes.map(c => <li key={c.id} className="set-change" data-change={c.id} data-undone={c.undone ? '' : undefined}>
      <span>{c.text}</span>
      {c.undone ? <span className="set-change-word">已撤销</span> : <button type="button" className="link-btn" onClick={() => onUndo(c.id)}>撤销</button>}
    </li>)}
  </ul>;
}
