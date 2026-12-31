// yuan chat 逐行印的那种（管道、输出接到文件）和入口：读一行发一行，回复、任务、卡都印成行。可注入行来源、输出和连接，测试直接调 runChat。
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import type { PlanView } from '@yuan/shared';
import { yuanCommand } from '../command.ts';
import { loadConfig } from '../config.ts';
import { CoreDown, pair, type Link } from './client.ts';
import { Session, type ChatUi } from './session.ts';
import { cardLines, doneLine, paint, parseLine, planLines, taskLines } from './view.ts';

export type ChatIo = {
  lines: AsyncIterable<string>;
  /** 印一行（不带换行）。 */
  print(line: string): void;
  color: boolean;
  /** 管道模式：每行先等元闲下来再发，读完等收工；有卡没处理退出码 3。 */
  pipe: boolean;
};

export async function runChat(link: Link, io: ChatIo, first?: string): Promise<number> {
  const p = paint(io.color);
  // 每张清单上次印出来的样子；一样就不再印。
  const planShown = new Map<string, string>();
  const show = (n: number) => { const card = s.cards.get(n); if (card) for (const line of cardLines(n, card, p)) io.print(line); };
  const ui: ChatUi = {
    ready: () => { for (const plan of s.plans.values()) planShown.set(plan.id, planLines(plan).join('\n')); },
    card: show,
    closed: (n) => { io.print(p('dim', `[${n}] 关了`)); },
    task: (t, prev) => { for (const line of taskLines(prev, t, s.workerName)) io.print(p('dim', `· ${line}`)); },
    plan: (plan: PlanView) => {
      const lines = planLines(plan); const shown = lines.join('\n');
      if (planShown.get(plan.id) === shown) return;
      planShown.set(plan.id, shown);
      for (const line of lines) io.print(p('dim', line));
    },
    done: (done) => {
      if (!done.ok) for (const line of [done.text, done.hint, done.command]) { if (line) io.print(p('bad', line)); }
      else if (done.event_id !== null && done.text !== '') io.print(`${p('name', s.name)}：${done.text}`);
    },
    acted: (n, label, failure) => { io.print(failure === undefined ? `[${n}] ${label} · 收到` : p('bad', `[${n}] ${label} · ${failure}`)); },
    wrap: (w) => { io.print(doneLine(w.ms, w.cards, w.tasks)); },
    sys: (text) => { io.print(p('dim', text)); },
    bad: (text) => { io.print(p('bad', text)); },
  };
  const s = new Session(link, ui, { pipe: io.pipe });
  const handle = async (line: string) => {
    const input = parseLine(line, s.cards, s.used);
    if (io.pipe && input.kind !== 'none') io.print(p('dim', `› ${line.trim()}`));
    if (input.kind === 'quit') s.exitCode = 0;
    else if (input.kind === 'say') await s.say(input.text);
    else if (input.kind === 'act') await s.act(input.n, input.label, input.call);
    else if (input.kind === 'keys') show(input.n);
    else if (input.kind === 'closed') io.print(p('dim', `[${input.n}] 关了`));
  };
  // 管道读到头、等收工那会儿 exitCode 会在别处变，读的时候不能让类型以为它还是 null。
  const over = () => s.exitCode !== null;
  try {
    if (!await s.start()) return 1;
    if (first !== undefined) await s.say(first);
    const lines = io.lines[Symbol.asyncIterator]();
    while (!over()) {
      const next = await Promise.race([lines.next(), s.gone]);
      if (next === 'gone' || next.done === true) break;
      if (io.pipe && s.spoken) await s.waitTurn(false);
      if (!over()) await handle(next.value);
    }
    if (io.pipe && !over()) {
      await s.waitTurn(true);
      const left = [...s.cards].filter(([, card]) => card.blocks);
      if (left.length) { for (const [n] of left) show(n); s.exitCode = 3; }
      else { s.finish(); s.exitCode = 0; }
    }
  } catch (error) {
    if (!(error instanceof CoreDown)) throw error;
    s.lost();
  }
  await s.close();
  return s.exitCode ?? 0;
}

/** yuan chat：配对后进对话。标准输入输出都是终端时是整块的界面，不然逐行印；stdin 是管道时逐行发、读完等收工。 */
export async function chatCommand(dataDir: string, first: string | undefined, err = process.stderr): Promise<number> {
  const port = loadConfig(join(dataDir, 'config/yuan.yaml')).http.port;
  let link: Link;
  try { link = await pair(dataDir, port); } catch (error) {
    if (error instanceof CoreDown) { err.write(`元没在跑，先 ${yuanCommand(dataDir, 'start')}\n`); return 1; }
    throw error;
  }
  if (process.stdin.isTTY && process.stdout.isTTY) return (await import('./tui/run.ts')).runTui({ ...link, clean: true }, first);
  const rl = createInterface({ input: process.stdin });
  // 迭代器要马上建：管道的 stdin 可能在配对、发第一句时就读完关了，晚了建会永远等不到结束。
  const lines = rl[Symbol.asyncIterator]();
  const code = await runChat(link, { lines, print: (line) => { process.stdout.write(`${line}\n`); }, color: process.stdout.isTTY === true, pipe: !process.stdin.isTTY }, first);
  rl.close();
  return code;
}
