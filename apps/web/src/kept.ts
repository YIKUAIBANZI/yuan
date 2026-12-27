import { useEffect, useRef } from 'react';
import type { Dispatch } from 'react';
import type { Action, LocalMessage } from './chat-state.ts';
import type { HeldFolder } from './attach.tsx';
import type { Reply } from './msg-actions.tsx';
import { readLocal, writeLocal } from './ui-state.ts';

// 刷新页面还要在的东西：没发成的话、草稿挂的文件夹和引用记在 localStorage；附件内容太大，放 IndexedDB。
const OUTBOX_KEY = 'yuan.outbox';
const FOLDERS_KEY = 'yuan.draft-folders';
const REPLY_KEY = 'yuan.draft-reply';

type Kept = Omit<LocalMessage, 'files' | 'missing'> & { fileNames?: string[] };
const isObject = (v: unknown): v is object => typeof v === 'object' && v !== null;
const isKept = (v: unknown): v is Kept[] => Array.isArray(v) && v.every(x => isObject(x) && 'localId' in x && 'text' in x);
const isFolders = (v: unknown): v is Record<string, HeldFolder[]> => isObject(v) && Object.values(v).every(Array.isArray);
const isReply = (v: unknown): v is { conv: string; reply: Reply } | null => v === null || (isObject(v) && 'conv' in v && 'reply' in v);

/** 上次没发成的话。关页面时还在发的，结果不知道，当「没收到确认」；附件读回来之前先记作没存下。 */
export const readOutbox = (): LocalMessage[] => readLocal(OUTBOX_KEY, [], isKept).map(({ fileNames, ...item }) =>
  ({ ...item, state: item.state === 'sending' ? 'unconfirmed' : item.state, ...(fileNames && { missing: fileNames }) }));

/** core 已经收下的不记。 */
const writeOutbox = (outbox: LocalMessage[]) => writeLocal(OUTBOX_KEY, outbox.flatMap(({ files, missing, ...item }) => {
  if (item.state === 'recorded') return [];
  const fileNames = files?.map(f => f.name) ?? missing;
  return [{ ...item, ...(fileNames && { fileNames }) }];
}));

export const readFolders = (conv: string): HeldFolder[] => readLocal(FOLDERS_KEY, {}, isFolders)[conv] ?? [];
/** 还在认的（没有 ref）不记。 */
export const writeFolders = (conv: string, folders: HeldFolder[]) => {
  const all = { ...readLocal(FOLDERS_KEY, {}, isFolders), [conv]: folders.filter(f => f.ref) };
  writeLocal(FOLDERS_KEY, Object.fromEntries(Object.entries(all).filter(([, held]) => held.length > 0)));
};

export const readReply = (conv: string): Reply | null => { const kept = readLocal(REPLY_KEY, null, isReply); return kept?.conv === conv ? kept.reply : null; };
export const writeReply = (conv: string, reply: Reply | null) => writeLocal(REPLY_KEY, reply && { conv, reply });

let opened: Promise<IDBDatabase> | undefined;
const database = () => opened ??= new Promise<IDBDatabase>((resolve, reject) => {
  const request = indexedDB.open('yuan', 1);
  request.onupgradeneeded = () => { request.result.createObjectStore('files'); };
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});
async function files<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => () => T): Promise<T> {
  const tx = (await database()).transaction('files', mode);
  const result = run(tx.objectStore('files'));
  return new Promise((resolve, reject) => { tx.oncomplete = () => resolve(result()); tx.onabort = () => reject(tx.error); });
}
/** 空列表就是清掉。存不下（配额、隐私模式）不影响发送，只是刷新后这份附件没了。 */
const keepFiles = (key: string, list: File[]) => void files('readwrite', store => {
  if (list.length > 0) store.put(list, key); else store.delete(key);
  return () => undefined;
}).catch(() => undefined);
export const keepDraftFiles = (conv: string, list: File[]) => keepFiles(`draft:${conv}`, list);
const readFiles = () => files('readonly', store => {
  const keys = store.getAllKeys(); const values = store.getAll();
  return () => new Map(keys.result.map((key, i) => [String(key), values.result[i] as File[]]));
}).catch(() => new Map<string, File[]>());

/** 开机把存着的附件读回来（草稿的交给 onDrafts），之后发件列表一变就照着记。 */
export function useKept(outbox: LocalMessage[], dispatch: Dispatch<Action>, onDrafts: (drafts: [string, File[]][]) => void) {
  const stored = useRef(new Map(outbox.map(item => [item.localId, item.files])));
  useEffect(() => {
    void readFiles().then(all => {
      const sent = new Map<string, File[]>(); const drafts: [string, File[]][] = [];
      for (const [key, list] of all) {
        if (key.startsWith('sent:')) sent.set(key.slice(5), list); else drafts.push([key.slice(6), list]);
      }
      if (sent.size > 0) dispatch({ type: 'restoreFiles', files: sent });
      if (drafts.length > 0) onDrafts(drafts);
    });
  }, []);
  useEffect(() => {
    writeOutbox(outbox);
    const now = new Map(outbox.flatMap(item => item.state === 'recorded' ? [] : [[item.localId, item.files] as const]));
    // 只动这一页自己记过的：别的窗口存的不碰。
    for (const [id, list] of now) if (list && stored.current.get(id) !== list) keepFiles(`sent:${id}`, list);
    for (const id of stored.current.keys()) if (!now.has(id)) keepFiles(`sent:${id}`, []);
    stored.current = now;
  }, [outbox]);
}
