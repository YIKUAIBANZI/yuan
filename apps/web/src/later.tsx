import { useEffect, useState } from 'react';
import type { ComponentType } from 'react';

const parts: (() => Promise<unknown>)[] = [];
const RELOADED_KEY = 'yuan.reloaded';

/** 首屏用不着的一段代码：单独成包，页面空下来先取好；ahead 为假的太大又不常用，不先取。取到过就记住。 */
export function part<T>(load: () => Promise<T>, ahead = true): { get: () => Promise<T>; loaded: () => T | undefined } {
  let value: T | undefined;
  let asking: Promise<T> | undefined;
  const get = () => asking ??= load().then(v => value = v, (e: unknown) => { asking = undefined; throw e; });
  if (ahead) parts.push(get);
  return { get, loaded: () => value };
}

export function prefetchParts(): void {
  const all = () => { for (const get of parts) void get().catch(() => { /* 用到时再取一次。 */ }); };
  // Mac 壳的 WKWebView 没有 requestIdleCallback。
  if (typeof requestIdleCallback === 'function') requestIdleCallback(all, { timeout: 3000 });
  else setTimeout(all, 1000);
}

/** 主人要用的那段取不到：多半是看板重新构建过、旧包删了，整页换新的。草稿、引用、文件都记在本机，刷新不丢。
 *  core 连不上时不刷（刷了只剩浏览器的错误页）；同一版页面只刷一次，免得来回刷。 */
export async function reloadForNewBuild(): Promise<void> {
  const up = await fetch('/', { cache: 'no-store' }).then(r => r.ok, () => false);
  const build = document.querySelector('script[type=module]')?.getAttribute('src') ?? '';
  if (!up || sessionStorage.getItem(RELOADED_KEY) === build) return;
  sessionStorage.setItem(RELOADED_KEY, build);
  location.reload();
}

/** 用到才画的组件。取到之后同步画出来（React.lazy 头一次仍会空一拍）。 */
export function later<P extends object>(load: () => Promise<ComponentType<P>>): ComponentType<P> {
  const code = part(load);
  return function Later(props: P) {
    const [, redraw] = useState(0);
    useEffect(() => { if (!code.loaded()) void code.get().then(() => redraw(n => n + 1), reloadForNewBuild); }, []);
    const Part = code.loaded();
    return Part ? <Part {...props} /> : null;
  };
}
