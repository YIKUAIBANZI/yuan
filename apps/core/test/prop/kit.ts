// 性质测试的三样工具：随机（带收缩）、穷举、状态空间搜索。不引依赖：收缩靠重放「抽过的数」，生成器不用另写。
import type Database from 'better-sqlite3';

export type Draw = {
  int(lo: number, hi: number): number;
  bool(): boolean;
  pick<T>(items: readonly T[]): T;
  list<T>(item: (d: Draw) => T, min?: number, max?: number): T[];
  /** 从字母表里拼一段；字母表可以放多字符的片段，专挑会出事的。 */
  text(alphabet: readonly string[], max?: number): string;
};
class Overrun extends Error {}

function drawer(next: (bound: number) => number): Draw {
  const d: Draw = {
    int: (lo, hi) => lo + next(hi - lo + 1),
    bool: () => next(2) === 1,
    pick: (items) => items[next(items.length)] as (typeof items)[number],
    list: (item, min = 0, max = 8) => Array.from({ length: d.int(min, max) }, () => item(d)),
    text: (alphabet, max = 12) => d.list(() => d.pick(alphabet), 0, max).join(''),
  };
  return d;
}
/** 固定种子的 mulberry32：同一份代码每次跑同一批例子，红了能复现。 */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const show = (v: unknown): string => { try { return JSON.stringify(v, (_k, x: unknown) => x instanceof Map || x instanceof Set ? [...x] : x, 1) ?? String(v); } catch { return String(v); } };

/** 对任意 gen 出来的值 check 都不抛。红了先收缩到最小的例子再报。 */
export async function forAll<T>(gen: (d: Draw) => T, check: (value: T) => unknown, options: { runs?: number; seed?: number } = {}): Promise<void> {
  const { runs = 300, seed = 1 } = options;
  const attempt = async (choices: readonly number[]): Promise<{ value: T; error: unknown } | undefined> => {
    let i = 0; let value: T;
    try { value = gen(drawer((bound) => { const c = choices[i++]; if (c === undefined) throw new Overrun(); return Math.min(c, bound - 1); })); }
    catch (error) { if (error instanceof Overrun) return undefined; throw error; }
    try { await check(value); return undefined; } catch (error) { return { value, error }; }
  };
  for (let run = 0; run < runs; run++) {
    const rnd = random(seed * 1_000_003 + run); let choices: number[] = [];
    const value = gen(drawer((bound) => { const c = Math.floor(rnd() * bound); choices.push(c); return c; }));
    let first: unknown;
    try { await check(value); continue; } catch (error) { first = error; /* 往下收缩，再用最小的例子报 */ }
    let worst = await attempt(choices); let budget = 2000;
    for (let moved = worst !== undefined; moved && budget > 0;) {
      moved = false;
      const smaller = function* (): Generator<number[]> {
        for (let size = choices.length >> 1; size > 0; size >>= 1) for (let at = 0; at + size <= choices.length; at += size) yield [...choices.slice(0, at), ...choices.slice(at + size)];
        for (let at = 0; at < choices.length; at++) { const c = choices[at] as number; for (const to of new Set([0, c >> 1, c - 1])) if (to >= 0 && to < c) yield choices.with(at, to); }
      };
      for (const candidate of smaller()) {
        if (budget-- <= 0) break;
        const failed = await attempt(candidate);
        if (failed) { worst = failed; choices = candidate; moved = true; break; }
      }
    }
    if (!worst) throw new Error(`第 ${run} 个例子红了但重放不出来，被测的东西不确定：${show(value)}\n${first instanceof Error ? first.message : String(first)}`, { cause: first });
    throw new Error(`反例（第 ${run} 个，已收缩）：${show(worst.value)}\n${worst.error instanceof Error ? worst.error.message : String(worst.error)}`, { cause: worst.error });
  }
}

/** 定义域有限：每一个都查到，过了就是证明。回查了几个，测试里断言这个数，免得域悄悄变空。 */
export function everyOne<T>(domain: Iterable<T>, check: (value: T) => void): number {
  let n = 0;
  for (const value of domain) {
    n++;
    try { check(value); } catch (error) { throw new Error(`反例：${show(value)}\n${error instanceof Error ? error.message : String(error)}`, { cause: error }); }
  }
  return n;
}
/** 笛卡尔积。 */
export function* product<const T extends readonly (readonly unknown[])[]>(...axes: T): Generator<{ -readonly [K in keyof T]: T[K][number] }> {
  const at = axes.map(() => 0);
  if (axes.some((a) => a.length === 0)) return;
  for (;;) {
    yield axes.map((a, i) => a[at[i] as number]) as { -readonly [K in keyof T]: T[K][number] };
    let i = axes.length - 1;
    while (i >= 0 && (at[i] = (at[i] as number) + 1) === (axes[i] as readonly unknown[]).length) at[i--] = 0;
    if (i < 0) return;
  }
}

/**
 * 在真账本、真代码上搜状态空间：从现在的库出发，把 ops 的每种先后走到 depth 层，每到一个没见过的状态查一次不变量。
 * 靠 SAVEPOINT 回到上一步，不重建库；代码里的 db.transaction 自动变成嵌套的。ops 只能是同步的，抛错算「这一步不让做」。
 * key 把状态化成串（去掉时间和随机号），决定哪些算同一个状态。返回走过几个状态；没走穿 depth 层以外的，不算证明。
 */
export function explore(db: Database.Database, options: { ops: Record<string, () => void>; key: () => string; invariant: () => void; depth: number; allowThrow?: (error: unknown) => boolean }): { states: number; steps: number } {
  const { ops, key, invariant, depth, allowThrow = () => true } = options;
  const best = new Map<string, number>(); let steps = 0;
  const visit = (left: number, path: string[]) => {
    const k = key(); const seen = best.get(k);
    if (seen !== undefined && seen >= left) return;
    if (seen === undefined) { try { invariant(); } catch (error) { throw new Error(`反例：${path.join(' → ') || '（起点）'}\n${error instanceof Error ? error.message : String(error)}\n状态：${k}`, { cause: error }); } }
    best.set(k, left);
    if (left === 0) return;
    for (const [name, op] of Object.entries(ops)) {
      db.exec('SAVEPOINT explore'); steps++;
      try {
        let done = true;
        try { op(); } catch (error) { if (!allowThrow(error)) throw error; done = false; }
        if (done) visit(left - 1, [...path, name]);
      } finally { db.exec('ROLLBACK TO explore'); db.exec('RELEASE explore'); }
    }
  };
  visit(depth, []);
  return { states: best.size, steps };
}
