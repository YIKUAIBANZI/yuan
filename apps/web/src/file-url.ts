export const fileUrl = (id: string, suffix = '') => `/api/files/${encodeURIComponent(id)}${suffix}`;

// 文件归档、恢复后加一：任务详情里列的文档跟着变，开着的详情当场重取结果卡。
let filesRev = 0;
const listeners = new Set<() => void>();
export const filesChanged = () => { filesRev++; for (const l of listeners) l(); };
/** 文件变了叫一声；返回的函数取消订阅。 */
export const onFilesChanged = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
export const currentFilesRev = () => filesRev;
