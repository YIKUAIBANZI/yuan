// yuan chat 的循环：读一行发一行，事件流印回复、任务和卡，算收工。可注入行来源、输出和连接，e2e 直接调 runChat。
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { clearLine, cursorTo } from 'node:readline';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { AgentStatus, BrainResponse, ChatDone, InboxResponse, MessagesResponse, MetaResponse, PlanView, TasksResponse, TaskView } from '@yuan/shared';
import { yuanCommand } from '../command.ts';
import { loadConfig } from '../config.ts';
import { call, CoreDown, failText, get, pair, stream, type Link } from './client.ts';
import { awaitingAcceptance, cardLines, doneLine, inboxCard, paint, parseLine, phaseOf, planLines, taskLines, verdictCard, wordingOf, type Call, type Card, type Phase } from './view.ts';

export type ChatIo = {
  lines: AsyncIterable<string>;
  /** 印一行（不带换行）；终端下由调用方负责把提示符挪到下面。 */
  print(line: string): void;
  color: boolean;
  /** 管道模式：每行先等元闲下来再发，读完等收工；有卡没处理退出码 3。 */
  pipe: boolean;
  thinking?(on: boolean): void;
};

// cards：这一轮出过的卡，待验收的也算；只有阻塞的拦收工。
type Round = { since: number; cards: Set<string>; tasks: Set<string>; done: boolean };
const POLL_MS = 300;
// 票先变成等主人、卡后进收件箱，中间看着像卡住了；等这么久卡还没来才算真卡住。
const CARD_GRACE_MS = 10_000;
// 旧 core 的 /api/tasks 没有 plans。
const plansOf = (r: TasksResponse): PlanView[] => (r as Partial<TasksResponse>).plans ?? [];

export async function runChat(link: Link, io: ChatIo, first?: string): Promise<number> {
  const p = paint(io.color);
  let name = '元';
  // 主人自己接的模型当工人时，编号没人认得，印他起的名字。
  let workerNames = new Map<string, string>();
  const workerName = (id: string) => workerNames.get(id) ?? id;
  const cards = new Map<number, Card>(); const numberOf = new Map<string, number>(); let used = 0;
  const phases = new Map<string, Phase>(); const titles = new Map<string, TaskView>();
  const ended = new Set<string>(); const reported = new Set<string>();
  // 每张清单上次印出来的样子；一样就不再印。
  const planShown = new Map<string, string>();
  // 被后面一单拿去用、收起了验收卡的票；那一单没做成，它回到等验收，卡要再开出来。
  const folded = new Set<string>();
  // 一扇窗：从主人最后一句话算起，到收工为止。
  let round = null as Round | null;
  let blockedSince = 0;
  let exitCode: number | null = null;

  const show = (n: number) => { const card = cards.get(n); if (card) for (const line of cardLines(n, card, p)) io.print(line); };
  const open = (card: Card) => {
    if (numberOf.has(card.ref)) return;
    const n = ++used; numberOf.set(card.ref, n); cards.set(n, card);
    round?.cards.add(card.ref);
    show(n);
  };
  const close = (ref: string) => {
    const n = numberOf.get(ref);
    if (n === undefined || !cards.has(n)) return;
    cards.delete(n); io.print(p('dim', `[${n}] 关了`));
  };

  let inboxQueue = Promise.resolve();
  const refreshInbox = () => {
    inboxQueue = inboxQueue.then(async () => {
      const { items } = await get<InboxResponse>(link, '/api/inbox');
      const live = new Set<string>();
      for (const item of items) { const card = inboxCard(item, workerName); if (card) { live.add(card.ref); open(card); } }
      for (const [, card] of cards) if (card.blocks && !live.has(card.ref)) close(card.ref);
    });
    return inboxQueue;
  };
  const onTask = (t: TaskView) => {
    const prev = phases.get(t.id);
    for (const line of taskLines(prev, t, workerName)) io.print(p('dim', `· ${line}`));
    if (prev !== undefined && prev !== 'ended' && t.ticket_status === 'ended') ended.add(t.id);
    phases.set(t.id, phaseOf(t)); titles.set(t.id, t);
    round?.tasks.add(t.id);
    if (t.accepted_at !== null || t.branch_discarded_at !== null || t.used_by !== undefined) close(`verdict:${t.id}`);
    if (t.used_by !== undefined) folded.add(t.id);
    else if (folded.delete(t.id) && awaitingAcceptance(t)) { numberOf.delete(`verdict:${t.id}`); open(verdictCard(t)); }
  };
  const onPlan = (plan: PlanView) => {
    const lines = planLines(plan); const shown = lines.join('\n');
    if (planShown.get(plan.id) === shown) return;
    planShown.set(plan.id, shown);
    for (const line of lines) io.print(p('dim', line));
  };
  // 汇报带着它报到的票（report_tickets）；说过了这张票才算报完。core 只把做完（done/end）的票挂上去，失败、取消的等不到。
  const noteReports = (messages: MessagesResponse['messages']) => {
    for (const m of messages) if (m.type === 'assistant_message') for (const r of m.report_tickets ?? []) if (r.state !== 'doubt') reported.add(r.id);
  };
  const onDone = async (done: ChatDone) => {
    io.thinking?.(false);
    if (!done.ok) { for (const line of [done.text, done.hint, done.command]) if (line) io.print(p('bad', line)); return; }
    if (done.event_id === null || done.text === '') return;
    io.print(`${p('name', name)}：${done.text}`);
    // 交互模式下主人就在终端前，印出来的字算他看过；管道模式是脚本在读，不算。
    if (!io.pipe) await call(link, 'POST', '/api/attention', { turn_id: done.turn_id, chars: [...done.text].length });
    const { messages } = await get<MessagesResponse>(link, '/api/messages?limit=20');
    noteReports(messages);
    const said = messages.find(m => m.event_id === done.event_id);
    if (said?.type === 'assistant_message') for (const r of said.report_tickets ?? []) if (r.state === 'awaiting') open(verdictCard(r));
  };

  // 元在不在做事（不看卡）：在想、有没处理的话、任务在跑或在派、做完了还没汇报、刚受阻卡还没到。
  const quiet = async (): Promise<boolean> => {
    const status = await get<AgentStatus>(link, '/api/agent/status');
    const m = await get<MessagesResponse>(link, '/api/messages?limit=50');
    const r = await get<TasksResponse>(link, '/api/tasks'); const { tasks } = r;
    noteReports(m.messages);
    if (status.state !== 'idle' || m.pending.length > 0) return false;
    // 清单还在跑：步骤之间票会有一拍全停着（等判、等补开工），不算做完。
    if (plansOf(r).some(plan => plan.status === 'active')) return false;
    if (tasks.some(t => t.ticket_status === 'open' || t.ticket_status === 'running' || t.waiting_on === 'delegating'
      || (ended.has(t.id) && (t.outcome === 'done' || t.outcome === 'end') && t.report_mode !== 'mute' && !reported.has(t.id) && !t.plan?.held))) return false;
    if (!tasks.some(t => t.waiting_on === 'blocked')) { blockedSince = 0; return true; }
    blockedSince ||= Date.now();
    return Date.now() - blockedSince >= CARD_GRACE_MS;
  };
  const finish = () => {
    if (!round || round.done) return;
    round.done = true;
    // 清单的一步换过票只印一次，取后派的那张（就是这一步现在的票）。
    const latest = new Map([...round.tasks].map(id => { const plan = titles.get(id)?.plan; return [plan ? `${plan.id}:${plan.key}` : id, id] as const; }));
    const tasks = [...latest.values()].flatMap(id => { const t = titles.get(id); return t ? [{ title: t.title, wording: wordingOf(t) }] : []; });
    io.print(doneLine(Date.now() - round.since, round.cards.size, tasks));
  };
  // 元答完了主人说的话：没有在跑的一轮，也没有没处理的话。
  const answered = async (): Promise<boolean> => {
    const status = await get<AgentStatus>(link, '/api/agent/status');
    const m = await get<MessagesResponse>(link, '/api/messages?limit=50');
    noteReports(m.messages);
    return status.turn_id === null && m.pending.length === 0;
  };
  // 管道模式下一行等到：元闲下来，或者这一句之后出了卡等主人（工人卡在审批上时票还算在跑）。
  // 每拍对一遍收件箱：卡可能还在事件流里没到，下一行的卡号要对得上。
  const waitTurn = async (all: boolean) => {
    while (exitCode === null) {
      await delay(POLL_MS); await refreshInbox();
      const blocking = [...cards.values()].filter(c => c.blocks);
      if (blocking.some(c => round?.cards.has(c.ref)) || await quiet()) return;
      // 读完时连进来之前就开着的卡也算，但先等元把这一句答完。
      if (all && blocking.length > 0 && await answered()) return;
    }
  };

  const say = async (text: string, threadId?: string) => {
    const r = await call(link, 'POST', '/api/messages', { text, client_id: `cli-${randomUUID()}`, ...(threadId && { thread_id: threadId }) });
    if (r.status !== 202) { io.print(p('bad', `${r.status} ${failText(r)}`)); return; }
    round = { since: Date.now(), cards: new Set(), tasks: new Set(), done: false };
  };
  const act = async (n: number, label: string, c: Call) => {
    if (c.path === '/api/messages') { const body = c.body as { text: string; thread_id: string }; await say(body.text, body.thread_id); return; }
    let body = c.body;
    if (c.nonce) {
      const r = await call(link, 'POST', '/api/privileged/nonces', c.nonce);
      if (!r.ok) { io.print(p('bad', `[${n}] ${label} · ${r.status} ${failText(r)}`)); return; }
      body = { ...body, nonce: (r.body as { nonce: string }).nonce, confirm_method: 'session_nonce' };
    }
    const r = await call(link, c.method, c.path, body);
    if (!r.ok) { io.print(p('bad', `[${n}] ${label} · ${r.status} ${failText(r)}`)); return; }
    io.print(`[${n}] ${label} · 收到`);
  };
  const handle = async (line: string) => {
    const input = parseLine(line, cards, used);
    if (io.pipe && input.kind !== 'none') io.print(p('dim', `› ${line.trim()}`));
    if (input.kind === 'quit') exitCode = 0;
    else if (input.kind === 'say') await say(input.text);
    else if (input.kind === 'act') await act(input.n, input.label, input.call);
    else if (input.kind === 'keys') show(input.n);
    else if (input.kind === 'closed') io.print(p('dim', `[${input.n}] 关了`));
  };

  const abort = new AbortController();
  let stopped = () => {};
  const gone = new Promise<'gone'>(resolve => { stopped = () => { resolve('gone'); }; });
  // core 没了：事件流断了，或者哪个请求连不上，都走这一句。
  const lost = () => {
    if (exitCode === null) { io.print(p('bad', `${name}断开了`)); exitCode = 1; }
    stopped();
  };
  const report = (error: unknown) => {
    if (error instanceof CoreDown) lost();
    else io.print(p('bad', error instanceof Error ? error.message : String(error)));
  };
  let initial: TasksResponse;
  try {
    ({ name } = await get<MetaResponse>(link, '/api/meta'));
    initial = await get<TasksResponse>(link, '/api/tasks');
    workerNames = new Map((await get<BrainResponse>(link, '/api/brain')).brains.filter(b => b.custom).map(b => [b.id, b.label]));
  } catch (error) {
    if (!(error instanceof CoreDown)) throw error;
    lost();
    return 1;
  }
  for (const t of initial.tasks) { phases.set(t.id, phaseOf(t)); titles.set(t.id, t); if (t.used_by !== undefined) folded.add(t.id); }
  for (const plan of plansOf(initial)) planShown.set(plan.id, planLines(plan).join('\n'));
  const events = stream(link, abort.signal);
  // 事件流一断（core 停了）就结束会话。
  const listening = (async () => {
    for await (const event of events) {
      // 循环兜底：一条事件处理坏了记一行，接着听。
      try {
        if (event.type === 'chat.done') await onDone(event.data as ChatDone);
        else if (event.type === 'agent.status') io.thinking?.((event.data as AgentStatus).state !== 'idle');
        else if (event.type === 'task.updated') onTask(event.data as TaskView);
        else if (event.type === 'plan.updated') onPlan(event.data as PlanView);
        else if (event.type === 'inbox.added' || event.type === 'inbox.resolved') await refreshInbox();
        else if (event.type === 'chat.sys') io.print(p('dim', (event.data as { text: string }).text));
      } catch (error) { report(error); }
    }
    lost();
  })();
  // 收工只在交互模式下自己盯；管道模式在读行的间隙和读完时等。
  const watching = (async () => {
    while (exitCode === null && !io.pipe) {
      await delay(POLL_MS);
      try {
        if (round && !round.done && [...round.cards].every(ref => !cards.get(numberOf.get(ref) ?? 0)?.blocks) && await quiet()) finish();
      } catch (error) { report(error); }
    }
  })();

  try {
    await refreshInbox();
    // 看板任务栏里的「待验收」：有审批卡挂着的不算。
    const { items } = await get<InboxResponse>(link, '/api/inbox');
    for (const t of titles.values()) if (awaitingAcceptance(t) && !items.some(i => i.kind === 'approval' && i.context?.ticket_id === t.id)) open(verdictCard(t));

    if (first !== undefined) await say(first);
    const lines = io.lines[Symbol.asyncIterator]();
    while (exitCode === null) {
      const next = await Promise.race([lines.next(), gone]);
      if (next === 'gone' || next.done === true) break;
      if (io.pipe && round) await waitTurn(false);
      if (exitCode === null) await handle(next.value);
    }
    if (io.pipe && exitCode === null) {
      await waitTurn(true);
      const left = [...cards].filter(([, card]) => card.blocks);
      if (left.length) { for (const [n] of left) show(n); exitCode = 3; }
      else { round ??= { since: Date.now(), cards: new Set(), tasks: new Set(), done: false }; finish(); exitCode = 0; }
    }
  } catch (error) {
    if (!(error instanceof CoreDown)) throw error;
    lost();
  }
  exitCode ??= 0;
  abort.abort();
  await Promise.all([listening, watching]);
  return exitCode;
}

/** yuan chat：配对后进对话；终端下是交互，stdin 是管道时逐行发、读完等收工。 */
export async function chatCommand(dataDir: string, first: string | undefined, err = process.stderr): Promise<number> {
  const port = loadConfig(join(dataDir, 'config/yuan.yaml')).http.port;
  let link: Link;
  try { link = await pair(dataDir, port); } catch (error) {
    if (error instanceof CoreDown) { err.write(`元没在跑，先 ${yuanCommand(dataDir, 'start')}\n`); return 1; }
    throw error;
  }
  const tty = process.stdin.isTTY === true && process.stdout.isTTY === true;
  const rl = createInterface({ input: process.stdin, output: tty ? process.stdout : undefined, terminal: tty });
  let prompt = '› ';
  // Ctrl-C 只断开终端，不碰 core：关掉 rl，读行结束，runChat 和 /quit 一样收尾。关了之后还会印几行（事件流没停），不再刷提示符。
  let open = true;
  rl.on('close', () => { open = false; });
  rl.on('SIGINT', () => { rl.close(); });
  const reprompt = () => { if (open) rl.prompt(true); };
  rl.setPrompt(prompt);
  const print = tty
    ? (line: string) => { clearLine(process.stdout, 0); cursorTo(process.stdout, 0); process.stdout.write(`${line}\n`); reprompt(); }
    : (line: string) => { process.stdout.write(`${line}\n`); };
  const thinking = (on: boolean) => { const next = on ? '… ' : '› '; if (next === prompt || !open) return; prompt = next; rl.setPrompt(prompt); reprompt(); };
  if (tty) rl.prompt();
  // 迭代器要马上建：管道的 stdin 可能在配对、发第一句时就读完关了，晚了建会永远等不到结束。
  const input = rl[Symbol.asyncIterator]();
  const lines = (async function* () { for await (const line of { [Symbol.asyncIterator]: () => input }) { yield line; if (tty) reprompt(); } })();
  const code = await runChat(link, { lines, print, color: process.stdout.isTTY === true, pipe: !process.stdin.isTTY, ...(tty && { thinking }) }, first);
  rl.close();
  return code;
}
