// 两段全文按行比：加的、删的、没变的。没变的只留改动上下各 CONTEXT 行，中间省掉的折成一行「…」。

export type DiffLine = { kind: 'add' | 'del' | 'ctx'; text: string };

const CONTEXT = 2;
const lines = (text: string) => { const out = text.split('\n'); if (out.at(-1) === '') out.pop(); return out; };

/** 最长公共子序列，按行。 */
export function lineDiff(before: string, after: string): DiffLine[] {
  const a = lines(before), b = lines(after);
  // lcs(i, j)：a 从 i 起、b 从 j 起的最长公共行数，摊平成一维。
  const w = b.length + 1;
  const table = new Uint32Array((a.length + 1) * w);
  const lcs = (i: number, j: number) => table[i * w + j] as number;
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) {
    table[i * w + j] = a[i] === b[j] ? lcs(i + 1, j + 1) + 1 : Math.max(lcs(i + 1, j), lcs(i, j + 1));
  }
  const all: DiffLine[] = [];
  let i = 0, j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { all.push({ kind: 'ctx', text: a[i] as string }); i++; j++; }
    // 平手时先删后加，读起来是「这行换成那行」。
    else if (i < a.length && (j === b.length || lcs(i + 1, j) >= lcs(i, j + 1))) { all.push({ kind: 'del', text: a[i] as string }); i++; }
    else { all.push({ kind: 'add', text: b[j] as string }); j++; }
  }
  const near = all.map(() => false);
  all.forEach((line, n) => {
    if (line.kind === 'ctx') return;
    for (let k = Math.max(0, n - CONTEXT); k <= Math.min(all.length - 1, n + CONTEXT); k++) near[k] = true;
  });
  const out: DiffLine[] = [];
  all.forEach((line, n) => {
    if (near[n]) out.push(line);
    else if (n === 0 || near[n - 1]) out.push({ kind: 'ctx', text: '…' });
  });
  return out;
}
