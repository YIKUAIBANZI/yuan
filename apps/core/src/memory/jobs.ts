// 同一数据目录的速记和整理共用串行车道，调用方也不能绕过互斥。
const pending = new Map<string, Promise<unknown>>();
export async function memoryJob<T>(dataDir: string, job: () => Promise<T>): Promise<T> {
  const previous = pending.get(dataDir) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(job);
  pending.set(dataDir, next);
  try { return await next; } finally { if (pending.get(dataDir) === next) pending.delete(dataDir); }
}
