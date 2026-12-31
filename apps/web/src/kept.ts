import { useEffect, useRef } from 'react';
import type { Dispatch } from 'react';
import type { Action, LocalMessage } from './chat-state.ts';
import { dropFiles, loadFiles, storeFiles } from './kept-files.ts';
import { localKeys, readLocal, removeLocal, writeLocal } from './ui-state.ts';

// 没发成的话刷新页面还要在：每条一个键，附件在 IndexedDB 的 sent:<localId>。
// 几个窗口共用这些键，每个窗口只写自己这里变过的、只删自己这里发成或移除的，不整份重写。
const SENT = 'yuan.sent:';
/** 以前是整份一个键。 */
const OLD_KEY = 'yuan.outbox';

type Kept = Omit<LocalMessage, 'files' | 'missing'> & { fileNames?: string[]; at?: number };
const isKept = (v: unknown): v is Kept => typeof v === 'object' && v !== null && 'localId' in v && 'text' in v;
const isOld = (v: unknown): v is Kept[] => Array.isArray(v) && v.every(isKept);

/** 上次没发成的话，先发的在前。关页面时还在发的，结果不知道，当「没收到确认」；附件读回来之前先记作没存下。 */
export function readOutbox(): LocalMessage[] {
  const old = readLocal(OLD_KEY, [], isOld);
  if (old.every((item, at) => writeLocal(SENT + item.localId, { ...item, at }))) removeLocal(OLD_KEY);
  return localKeys(SENT).flatMap(key => readLocal<Kept | null>(key, null, (v): v is Kept => isKept(v)) ?? [])
    .sort((a, b) => (a.at ?? 0) - (b.at ?? 0))
    .map(({ fileNames, ...item }) => {
      delete item.at;
      return { ...item, state: item.state === 'sending' ? 'unconfirmed' : item.state, ...(fileNames && { missing: fileNames }) };
    });
}

const keptOf = ({ files, missing, ...item }: LocalMessage): Kept => {
  const fileNames = files?.map(f => f.name) ?? missing;
  return { ...item, ...(fileNames && { fileNames }) };
};
/** core 已经收下的不记。 */
const unsent = (outbox: LocalMessage[]) => outbox.filter(item => item.state !== 'recorded');

/** 开机把没发成的那几条的附件读回来，之后发件列表一变就照着记。 */
export function useKept(outbox: LocalMessage[], dispatch: Dispatch<Action>) {
  // 这个窗口眼里每一条现在记着的样子；照着它比，没变过的一条都不写，免得把别的窗口已经发成的又写回来。
  const stored = useRef(new Map(unsent(outbox).map(item => [item.localId, { row: JSON.stringify(keptOf(item)), files: item.files, held: Boolean(item.files ?? item.missing), at: undefined as number | undefined }])));
  useEffect(() => {
    const waiting = unsent(outbox).filter(item => item.missing).map(item => item.localId);
    if (waiting.length === 0) return;
    void loadFiles(waiting.map(id => `sent:${id}`)).then(all => {
      const files = new Map([...all].map(([key, list]) => [key.slice(5), list]));
      for (const [id, list] of files) { const was = stored.current.get(id); if (was) was.files = list; }
      if (files.size > 0) dispatch({ type: 'restoreFiles', files });
    });
  }, []);
  useEffect(() => {
    const now = new Map(unsent(outbox).map(item => [item.localId, item]));
    for (const [id, item] of now) {
      const was = stored.current.get(id);
      const kept = keptOf(item); const row = JSON.stringify(kept);
      const at = was?.at ?? readLocal<Kept | null>(SENT + id, null, (v): v is Kept => isKept(v))?.at ?? Date.now();
      if (was?.row !== row) writeLocal(SENT + id, { ...kept, at });
      if (item.files && was?.files !== item.files) void storeFiles(`sent:${id}`, item.files);
      stored.current.set(id, { row, files: item.files, held: Boolean(item.files ?? item.missing), at });
    }
    for (const [id, was] of stored.current) if (!now.has(id)) { removeLocal(SENT + id); if (was.held) dropFiles(`sent:${id}`); stored.current.delete(id); }
  }, [outbox]);
}
