// pnpm accept:v1 [编号…]：按 SPEC 第十章的编号逐条跑验收；没写的场景也占一行，记 FAIL。
import { readdirSync } from 'node:fs';
import { IDS } from './ids.ts';
import type { AcceptCtx, Scenario } from './harness.ts';

const LIMIT_MS = 180_000;
const wanted = process.argv.slice(2);
const unknown = wanted.filter((id) => !IDS.some(([known]) => known === id));
if (unknown.length) throw new Error(`没有这些编号：${unknown.join('、')}`);

const scenarios = new Map<string, Scenario>();
for (const file of readdirSync(new URL('./scenarios/', import.meta.url)).filter((f) => f.endsWith('.ts')).sort()) {
  const mod = await import(new URL(`./scenarios/${file}`, import.meta.url).href) as { default: Scenario[] };
  for (const s of mod.default) scenarios.set(s.id, s);
}

const firstLine = (error: unknown) => (error instanceof Error ? error.message : String(error)).split('\n')[0] ?? '';

async function runOne(s: Scenario): Promise<string | undefined> {
  const cleanups: (() => unknown)[] = [];
  const ctx: AcceptCtx = { defer: (fn) => { cleanups.push(fn); } };
  let reason: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const running = s.run(ctx);
  // 超时之后场景还可能抛错，不能变成未处理的拒绝把整轮带崩。
  running.catch(() => undefined);
  try {
    await Promise.race([running, new Promise<never>((_, reject) => { timer = setTimeout(() => { reject(new Error(`超过 ${LIMIT_MS / 1000} 秒`)); }, LIMIT_MS); })]);
  } catch (error) {
    reason = firstLine(error);
  } finally {
    clearTimeout(timer);
  }
  // 后建的先拆：core 先关，再删它用的目录。一项清理失败不能拦住其余几项。
  for (const fn of cleanups.reverse()) {
    try { await fn(); } catch (error) { console.error(error); reason ??= `清理失败：${firstLine(error)}`; }
  }
  return reason;
}

let pass = 0;
let fail = 0;
for (const [id, name] of IDS) {
  if (wanted.length && !wanted.includes(id)) continue;
  const s = scenarios.get(id);
  const reason = s ? await runOne(s) : '未实现';
  if (reason === undefined) { pass++; console.log(`PASS ${id} ${name}`); }
  else { fail++; console.log(`FAIL ${id} ${name} — ${reason}`); }
}
console.log(`汇总：PASS ${pass} / FAIL ${fail}`);
// 工人子进程、假模型的连接可能还挂着事件循环，跑完就退。
process.exit(fail ? 1 : 0);
