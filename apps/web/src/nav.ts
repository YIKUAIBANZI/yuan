import { flushSync } from 'react-dom';

export type NavKind = 'push' | 'pop' | 'tab';

/** 右栏换页：进详情从右边推进来，返回推回去，换页签淡过去。浏览器不支持或系统要求减少动效时直接换。 */
export function navigate(kind: NavKind, update: () => void): void {
  const doc = globalThis.document;
  if (!doc?.startViewTransition || globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches) { update(); return; }
  doc.documentElement.dataset.nav = kind;
  const transition = doc.startViewTransition(() => { flushSync(update); });
  void transition.finished.finally(() => { delete doc.documentElement.dataset.nav; });
}
