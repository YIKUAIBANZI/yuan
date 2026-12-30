// 元.app（Mac 壳）给网页开的口子；浏览器里打开看板时没有。
type Shell = { postMessage: (message: { op: 'get' } | { op: 'set'; hotkey: string | null }) => Promise<{ hotkey: string | null }> };

export const shellOf = (): Shell | null => (window as unknown as { webkit?: { messageHandlers?: { yuanShell?: Shell } } }).webkit?.messageHandlers?.yuanShell ?? null;
