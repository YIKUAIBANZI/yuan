type Read = (path: string, init?: RequestInit) => Promise<Response>;
/** status 0：没有回话，或回的不是 JSON。 */
export type Got<T> = { ok: true; value: T } | { ok: false; status: number; error: string };

/** 读一份 JSON。断网、被拒、回的不是 JSON 都在这里收成一句能显示的话，读的人只分读到和没读到，不用各自接异常。 */
export async function getJson<T>(read: Read, path: string): Promise<Got<T>> {
  try {
    const r = await read(path);
    if (r.ok) return { ok: true, value: await r.json() as T };
    const said = (await r.json().catch(() => null) as { error?: string } | null)?.error;
    return { ok: false, status: r.status, error: said ?? `读取失败（${r.status}）` };
  } catch (e) {
    console.warn(`${path} 没读到：${String(e)}`);
    return { ok: false, status: 0, error: '读取失败' };
  }
}
