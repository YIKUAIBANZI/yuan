export function fakeStorage() {
  const items = new Map<string, string>();
  return { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => void items.set(k, v), removeItem: (k: string) => void items.delete(k),
    key: (i: number) => [...items.keys()][i] ?? null, get length() { return items.size; } };
}
