// 设置各分区取数和改数：一个分区对着 core 的一个地址，改完 core 回整页的新数据。
import { useCallback, useEffect, useRef, useState } from 'react';
import type { SettingsError } from '@yuan/shared';
import { getJson } from '../get-json.ts';

export type Read = (path: string, init?: RequestInit) => Promise<Response>;
/** 写请求断在半路：可能已经落盘，所以不说「没存上」，和聊天里没收到回执用同一句。 */
export const UNCONFIRMED = '没有收到确认，可能未保存';
/** 交一次写，只问成没成：成了回 null，被拒回 core 那句，断在半路回「没有收到确认」。 */
export async function tryWrite(read: Read, path: string, method: 'POST' | 'PUT' | 'DELETE', body?: unknown): Promise<string | null> {
  const r = await read(path, { method, body: JSON.stringify(body ?? {}) }).catch(() => null);
  return r === null ? UNCONFIRMED : r.ok ? null : (await r.json() as SettingsError).error;
}
/** 汇报方式（通用页）和主动消息先发哪个（渠道页）在 core 是同一个地址。 */
export const NOTIFY_API = '/api/settings/notify';
/** 改一处：成了把回来的整页换上、回 null；没成回 core 那句话。 */
export type Send = (path: string, method: 'POST' | 'PUT' | 'DELETE', body?: unknown) => Promise<string | null>;

// 读失败记在同一个 state 里：分区还没有数据时据此说「读不出来」，有了就留着上一份。MISSING：core 没带这个功能（404）。
const FAILED = Symbol('failed');
const MISSING = Symbol('missing');

/** path 的数据；stamp 变了重拉（元在聊天里替你改了设置）。 */
export function useSettings<T>(read: Read, path: string, stamp: number): { data: T | null; failed: boolean; missing: boolean; set: (next: T) => void; send: Send; reload: () => Promise<void> } {
  const [got, setData] = useState<T | null | typeof FAILED | typeof MISSING>(null);
  // on：组件还在；seq：只认最后一次发出的读，path 变了旧的晚到不盖新的。
  const live = useRef({ on: true, seq: 0 });
  useEffect(() => { live.current.on = true; return () => { live.current.on = false; }; }, []);
  const reload = useCallback(() => {
    const seq = ++live.current.seq;
    return getJson<T>(read, path).then(got => {
      const next = got.ok ? got.value : got.status === 404 ? MISSING : FAILED;
      if (live.current.on && seq === live.current.seq) setData(prior => next === FAILED && prior !== null && prior !== FAILED ? prior : next);
    });
  }, [read, path]);
  useEffect(() => { void reload(); }, [reload, stamp]);
  const send = useCallback<Send>(async (to, method, body) => {
    const r = await read(to, { method, body: JSON.stringify(body ?? {}) }).catch(() => null);
    if (r === null) return UNCONFIRMED;
    if (r.status === 204) return null;
    const json = await r.json() as T | SettingsError;
    if (!r.ok) return (json as SettingsError).error;
    if (live.current.on) setData(json as T);
    return null;
  }, [read]);
  return { data: got === FAILED || got === MISSING ? null : got, failed: got === FAILED, missing: got === MISSING, set: setData, send, reload };
}

/** 一句会自己消失的报错。 */
export function useFlash(ms = 5000): [string | null, (text: string | null) => void] {
  const [text, setText] = useState<string | null>(null);
  useEffect(() => {
    if (text === null) return;
    const timer = window.setTimeout(() => setText(null), ms);
    return () => window.clearTimeout(timer);
  }, [text, ms]);
  return [text, setText];
}
