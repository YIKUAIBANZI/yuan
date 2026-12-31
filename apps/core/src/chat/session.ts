// 和一个在跑的元说话的那一段：听事件、开卡关卡、发话、点卡、算收工。终端界面和逐行印的那种共用，画成什么样由 ChatUi 定。
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { convTitle, MAIN_CONV } from '@yuan/shared';
import type { AgentStatus, AgentStep, ArchiveEvent, BotsResponse, BrainResponse, ChatDone, ConversationsResponse, ConversationView, InboxItem, InboxResponse, MessageAbout, MessagesResponse, MetaResponse, PanelSnapshot, PlanView, RecordedResponse, TasksResponse, TaskView, WorkerEvent } from '@yuan/shared';
import { workerNameOf } from '../workers/registry.ts';
import { call, CoreDown, failText, get, stream, type Link, type Reply, type SseEvent } from './client.ts';
import { awaitingAcceptance, inboxCard, phaseOf, verdictCard, wordingOf, type Call, type Card, type Phase } from './view.ts';

export type Wrap = { ms: number; cards: number; tasks: { title: string; wording: string }[] };
export type ChatUi = {
  /** 连上了：名字、已有的任务和清单都在 session 上。 */
  ready(): void;
  card(n: number, card: Card): void;
  closed(n: number, card: Card): void;
  /** prev 是它上一拍走到哪；undefined 是头一回见。 */
  task(t: TaskView, prev: Phase | undefined): void;
  plan(plan: PlanView): void;
  done(done: ChatDone): void;
  /** 点了一张卡；failure 有值是 core 没答应的原话。 */
  acted(n: number, label: string, failure?: string): void;
  wrap(w: Wrap): void;
  sys(text: string): void;
  bad(text: string): void;
  /**
   * 共用的这层不管的事件原样给：在想什么、做到哪一步、流式的字。只有终端界面接：接了的能换对话，
   * 也自己列任务（对话列表、收件箱、移除了哪些都给它读好），做完的任务不另开卡。
   */
  event?(event: SseEvent): void;
};
/** 换到一条对话时摆出来的：历史里的几句，和正说到一半的那一轮。 */
export type Arrival = { said: ArchiveEvent[]; live: SseEvent[]; status: AgentStatus };

// cards：这一轮出过的卡，待验收的也算；只有阻塞的拦收工。
type Round = { conv: string; since: number; cards: Set<string>; tasks: Set<string>; done: boolean };
/** 属于某一条对话的事件；别的（任务、收件箱、列表）跟在哪条对话里无关。 */
const CHAT = new Set(['chat.delta', 'chat.done', 'chat.sys', 'agent.step', 'agent.status', 'agent.file']);
const POLL_MS = 300;
// 票先变成等主人、卡后进收件箱，中间看着像卡住了；等这么久卡还没来才算真卡住。
const CARD_GRACE_MS = 10_000;
/** 头一回进一条对话，摆最近几句。 */
const ARRIVE_SHOWN = 4;
/** 手上每件任务留多少条工人事件，够写最近几步。 */
const EVENTS_KEPT = 200;
/** 正在读时又要读：读完这次再读一次就够，不排长队。 */
function latest(read: () => Promise<void>): () => Promise<void> {
  let going: Promise<void> | null = null; let again = false;
  return () => {
    again = true;
    return going ??= (async () => { try { while (again) { again = false; await read(); } } finally { going = null; } })();
  };
}
// 对话里的时刻只记到秒。
const thisSecond = (): number => Math.floor(Date.now() / 1000) * 1000;
const turnOf = (e: SseEvent): string => (e.data as { turn_id: string }).turn_id;
// 旧 core 的 /api/tasks 没有 plans。
const plansOf = (r: TasksResponse): PlanView[] => (r as Partial<TasksResponse>).plans ?? [];

export class Session {
  name = '元';
  brain: BrainResponse | undefined;
  /** 开着的卡，按出现的先后编号。 */
  readonly cards = new Map<number, Card>();
  readonly tasks = new Map<string, TaskView>();
  readonly plans = new Map<string, PlanView>();
  /** 眼前这条对话：发话、停、状态、命令都跟着它。 */
  conv = MAIN_CONV;
  /** 所有对话；旧 core 没有这个接口时只有元。 */
  convs: ConversationView[] = [];
  bots: BotsResponse['bots'] = [];
  /** 收件箱原件和任务面板的快照：任务怎么分组要看它们。 */
  items: InboxItem[] = [];
  panel: PanelSnapshot | null = null;
  /** 用到几号了。 */
  used = 0;
  exitCode: number | null = null;
  /** core 没了。 */
  readonly gone: Promise<'gone'>;

  private readonly link: Link; private readonly ui: ChatUi;
  /** 管道模式：读行的一方自己等收工（waitTurn），回复不算主人看过。 */
  private readonly pipe: boolean;
  private readonly screen: boolean;
  /** 各条对话正说着的那一轮到现在的字和步骤：切过去时接得上。 */
  private readonly heard = new Map<string, SseEvent[]>();
  /** 摆出来过的话；各条对话最近一次是什么时候进去的。 */
  private readonly shown = new Set<string>();
  private readonly entered = new Map<string, number>([[MAIN_CONV, thisSecond()]]);
  /** 正在换过去，历史还没摆好；missed 是这当口又来了动静。 */
  private arriving: { missed: boolean } | null = null;
  // 主人自己接的模型当工人时，编号没人认得，印他起的名字。
  private workerNames = new Map<string, string>();
  private readonly numberOf = new Map<string, number>();
  private readonly phases = new Map<string, Phase>();
  private readonly ended = new Set<string>(); private readonly reported = new Set<string>();
  // 被后面一单拿去用、收起了验收卡的票；那一单没做成，它回到等验收，卡要再开出来。
  private readonly folded = new Set<string>();
  // 一扇窗：从主人最后一句话算起，到收工为止。
  private round: Round | null = null;
  private blockedSince = 0;
  private inboxQueue = Promise.resolve();
  private readonly abort = new AbortController();
  private stopped = () => {};
  private background: Promise<unknown> = Promise.resolve();

  constructor(link: Link, ui: ChatUi, o: { pipe: boolean }) {
    this.link = link; this.ui = ui; this.pipe = o.pipe; this.screen = ui.event !== undefined;
    this.gone = new Promise(resolve => { this.stopped = () => { resolve('gone'); }; });
  }

  readonly workerName = (id: string): string => this.workerNames.get(id) ?? id;
  readonly here = (): ConversationView | undefined => this.convs.find(c => c.id === this.conv);
  readonly titleOf = (conv: string): string => { const c = this.convs.find(x => x.id === conv); return (c && convTitle(c)) || this.name; };

  /** 读现状、开始听事件、把开着的卡摆出来。core 没了返回 false。 */
  async start(): Promise<boolean> {
    let initial: TasksResponse;
    try {
      ({ name: this.name } = await get<MetaResponse>(this.link, '/api/meta'));
      initial = await get<TasksResponse>(this.link, '/api/tasks');
      await this.readBrain();
    } catch (error) {
      if (!(error instanceof CoreDown)) throw error;
      this.lost();
      return false;
    }
    for (const t of initial.tasks) { this.phases.set(t.id, phaseOf(t)); this.tasks.set(t.id, t); if (t.used_by !== undefined) this.folded.add(t.id); }
    for (const plan of plansOf(initial)) this.plans.set(plan.id, plan);
    this.convs = [{ id: MAIN_CONV, kind: 'main', title: this.name, parent: null, pinned: true, position: 0, status: 'idle', doing: null, last: null }];
    if (this.screen) await Promise.all([this.readConvs(), this.readPanel()]);
    this.ui.ready();
    this.background = Promise.all([this.listen(), this.watch()]);
    await this.refreshInbox();
    if (this.screen) return true;
    // 看板任务栏里的「待验收」：有审批卡挂着的不算。
    const { items } = await get<InboxResponse>(this.link, '/api/inbox');
    for (const t of this.tasks.values()) if (awaitingAcceptance(t) && !items.some(i => i.kind === 'approval' && i.context?.ticket_id === t.id)) this.open(verdictCard(t));
    return true;
  }

  async close(): Promise<void> {
    this.exitCode ??= 0;
    this.abort.abort();
    await this.background;
  }

  /** core 没了：事件流断了，或者哪个请求连不上，都走这一句。 */
  lost(): void {
    if (this.exitCode === null) { this.ui.bad(`${this.name}断开了`); this.exitCode = 1; }
    this.stopped();
  }
  report(error: unknown): void {
    if (error instanceof CoreDown) this.lost();
    else this.ui.bad(error instanceof Error ? error.message : String(error));
  }

  /** 收下了返回 true。 */
  async say(text: string, extra: { thread_id?: string; about?: MessageAbout } = {}): Promise<boolean> {
    const { conv } = this;
    const r = await call(this.link, 'POST', '/api/messages', { text, client_id: `cli-${randomUUID()}`, ...extra, ...(conv !== MAIN_CONV && { conv }) });
    if (r.status !== 202) { this.ui.bad(`${r.status} ${failText(r)}`); return false; }
    this.shown.add((r.body as RecordedResponse).event_id);
    this.round = { conv, since: Date.now(), cards: new Set(), tasks: new Set(), done: false };
    return true;
  }
  /** 打一个动作；要确认令牌的先领。 */
  async send(c: Call): Promise<Reply> {
    if (!c.nonce) return call(this.link, c.method, c.path, c.body);
    const r = typeof c.nonce === 'string' ? await call(this.link, 'POST', c.nonce) : await call(this.link, 'POST', '/api/privileged/nonces', c.nonce);
    return r.ok ? call(this.link, c.method, c.path, { ...c.body, nonce: (r.body as { nonce: string }).nonce, confirm_method: 'session_nonce' }) : r;
  }
  async act(n: number, label: string, c: Call): Promise<boolean> {
    if (c.path === '/api/messages') { const { text, thread_id } = c.body as { text: string; thread_id: string }; return this.say(text, { thread_id }); }
    const r = await this.send(c);
    this.ui.acted(n, label, r.ok ? undefined : `${r.status} ${failText(r)}`);
    return r.ok;
  }

  /** 停下这一轮；停没停成看 core 接着推来的状态和那句话。 */
  async stop(): Promise<void> {
    const r = await call(this.link, 'POST', '/api/agent/stop', this.conv === MAIN_CONV ? {} : { conv: this.conv });
    if (!r.ok) this.ui.bad(`${r.status} ${failText(r)}`);
  }
  status(conv = this.conv): Promise<AgentStatus> { return get<AgentStatus>(this.link, this.at('/api/agent/status', conv)); }
  /** 带上是哪条对话；主线不带。 */
  at(path: string, conv = this.conv): string { return conv === MAIN_CONV ? path : `${path}${path.includes('?') ? '&' : '?'}conv=${encodeURIComponent(conv)}`; }

  /** 换到另一条对话：读它的历史和状态，交给 place 摆；摆好之后这条的事件才接着往外给。还没读完又换走了就不摆。 */
  async enter(conv: string, place: (a: Arrival) => void): Promise<void> {
    const visit: { missed: boolean } = { missed: true };
    this.arriving = visit; this.conv = conv;
    const at = thisSecond(); const before = this.entered.get(conv);
    try {
      let got = {} as MessagesResponse; let status = {} as AgentStatus;
      // 读的时候这条对话又有动静，读到的可能是旧的，再读一遍。
      while (visit.missed) {
        visit.missed = false;
        [got, status] = await Promise.all([get<MessagesResponse>(this.link, this.at('/api/messages?limit=20', conv)), this.status(conv)]);
        if (this.arriving !== visit) return;
      }
      this.entered.set(conv, at);
      place({ said: this.catchUp(got.messages, before), status, live: this.underway(conv, got, status) });
    } finally { if (this.arriving === visit) this.arriving = null; }
  }
  /** 头一回进来是最近几句；再回来只有离开以后新到的，没有新的就最后一句。 */
  private catchUp(messages: ArchiveEvent[], before: number | undefined): ArchiveEvent[] {
    const talk = messages.filter(m => (m.type === 'user_message' || m.type === 'assistant_message') && m.text !== '');
    const fresh = before === undefined ? talk.slice(-ARRIVE_SHOWN) : talk.filter(m => Date.parse(m.occurred_at) >= before && !this.shown.has(m.event_id));
    const said = fresh.length ? fresh : talk.slice(-1);
    for (const m of said) {
      if (m.type === 'assistant_message' && !this.shown.has(m.event_id)) this.saw(m.turn_id, m.text).catch((error: unknown) => { this.report(error); });
      this.shown.add(m.event_id);
    }
    return said;
  }
  /** 正说到一半的那一轮，从头到现在。 */
  private underway(conv: string, got: MessagesResponse, status: AgentStatus): SseEvent[] {
    // 话已经落盘、说完的那声还在路上的一轮，历史里有了，不再接一遍。
    const landed = new Set(got.messages.flatMap(m => m.type === 'assistant_message' ? [m.turn_id] : []));
    const heard = (this.heard.get(conv) ?? []).filter(e => !landed.has(turnOf(e)));
    // 连上之前就做过的几步，事件里没有。
    const known = new Set(heard.flatMap(e => e.type === 'agent.step' ? [(e.data as AgentStep).id] : []));
    const steps = status.turn_id !== null && !landed.has(status.turn_id) ? got.steps?.[status.turn_id] ?? [] : [];
    return [...steps.filter(s => !known.has(s.id)).map(data => ({ type: 'agent.step', data })), ...heard];
  }

  refreshInbox(): Promise<void> {
    // 上一次没读成的已经报过了，不连累这一次。
    this.inboxQueue = this.inboxQueue.catch(() => {}).then(async () => {
      const { items } = await get<InboxResponse>(this.link, '/api/inbox');
      this.items = items;
      const live = new Set<string>();
      for (const item of items) { const card = inboxCard(item, this.workerName); if (card) { live.add(card.ref); this.open(card); } }
      for (const [, card] of this.cards) if (card.blocks && !live.has(card.ref)) this.shut(card.ref);
    });
    return this.inboxQueue;
  }

  // 管道模式下一行等到：元闲下来，或者这一句之后出了卡等主人（工人卡在审批上时票还算在跑）。
  // 每拍对一遍收件箱：卡可能还在事件流里没到，下一行的卡号要对得上。
  async waitTurn(all: boolean): Promise<void> {
    while (this.exitCode === null) {
      await delay(POLL_MS); await this.refreshInbox();
      const blocking = [...this.cards.values()].filter(c => c.blocks);
      if (blocking.some(c => this.round?.cards.has(c.ref)) || await this.quiet()) return;
      // 读完时连进来之前就开着的卡也算，但先等元把这一句答完。
      if (all && blocking.length > 0 && await this.answered()) return;
    }
  }
  get spoken(): boolean { return this.round !== null; }
  finish(): void {
    const round = this.round ??= { conv: this.conv, since: Date.now(), cards: new Set(), tasks: new Set(), done: false };
    if (round.done) return;
    round.done = true;
    // 清单的一步换过票只印一次，取后派的那张（就是这一步现在的票）。
    const latest = new Map([...round.tasks].map(id => { const plan = this.tasks.get(id)?.plan; return [plan ? `${plan.id}:${plan.key}` : id, id] as const; }));
    const tasks = [...latest.values()].flatMap(id => { const t = this.tasks.get(id); return t ? [{ title: t.title, wording: wordingOf(t) }] : []; });
    // 说完就换走了的，不在别的对话里收它的工。
    if (round.conv === this.conv) this.ui.wrap({ ms: Date.now() - round.since, cards: round.cards.size, tasks });
  }

  private open(card: Card): void {
    if (this.screen && !card.blocks) return;
    if (this.numberOf.has(card.ref)) return;
    const n = ++this.used; this.numberOf.set(card.ref, n); this.cards.set(n, card);
    this.round?.cards.add(card.ref);
    this.ui.card(n, card);
  }
  private shut(ref: string): void {
    const n = this.numberOf.get(ref); const card = n === undefined ? undefined : this.cards.get(n);
    if (n === undefined || !card) return;
    this.cards.delete(n); this.ui.closed(n, card);
  }

  private async readBrain(): Promise<void> {
    this.brain = await get<BrainResponse>(this.link, '/api/brain');
    this.workerNames = new Map(this.brain.brains.filter(b => this.screen || b.custom).map(b => [workerNameOf(b.id), b.label]));
  }
  private readonly readConvs = latest(async () => {
    const r = await call(this.link, 'GET', '/api/conversations');
    if (r.status === 404) return;
    if (!r.ok) throw new Error(`GET /api/conversations → ${r.status} ${failText(r)}`);
    this.convs = (r.body as ConversationsResponse).conversations;
    if (this.round && !this.convs.some(c => c.id === this.round?.conv)) this.round = null;
    if (this.convs.some(c => c.bot)) this.bots = (await get<BotsResponse>(this.link, '/api/bots')).bots;
  });
  private async readPanel(): Promise<void> {
    const r = await call(this.link, 'GET', '/api/task-panel');
    if (r.ok) this.panel = r.body as PanelSnapshot;
  }
  /** 印在主人眼前的字算他看过。 */
  private async saw(turn: string, text: string): Promise<void> { await call(this.link, 'POST', '/api/attention', { turn_id: turn, chars: [...text].length }); }
  private onTask(t: TaskView): void {
    const prev = this.phases.get(t.id);
    this.ui.task(t, prev);
    if (prev !== undefined && prev !== 'ended' && t.ticket_status === 'ended') this.ended.add(t.id);
    this.phases.set(t.id, phaseOf(t)); this.tasks.set(t.id, t);
    this.round?.tasks.add(t.id);
    if (t.accepted_at !== null || t.branch_discarded_at !== null || t.used_by !== undefined) this.shut(`verdict:${t.id}`);
    if (t.used_by !== undefined) this.folded.add(t.id);
    else if (this.folded.delete(t.id) && awaitingAcceptance(t)) { this.numberOf.delete(`verdict:${t.id}`); this.open(verdictCard(t)); }
  }
  // 汇报带着它报到的票（report_tickets）；说过了这张票才算报完。core 只把做完（done/end）的票挂上去，失败、取消的等不到。
  private noteReports(messages: MessagesResponse['messages']): void {
    for (const m of messages) if (m.type === 'assistant_message') for (const r of m.report_tickets ?? []) if (r.state !== 'doubt') this.reported.add(r.id);
  }
  private async onDone(done: ChatDone): Promise<void> {
    // 刚切过来时从历史里摆过的，不再印一遍。
    if (done.event_id !== null && this.shown.has(done.event_id)) { this.ui.done({ ...done, text: '' }); return; }
    if (done.event_id !== null) this.shown.add(done.event_id);
    this.ui.done(done);
    if (!done.ok || done.event_id === null || done.text === '') return;
    // 交互模式下主人就在终端前，印出来的字算他看过；管道模式是脚本在读，不算。
    if (!this.pipe) await this.saw(done.turn_id, done.text);
    const { messages } = await get<MessagesResponse>(this.link, this.at('/api/messages?limit=20'));
    this.noteReports(messages);
    const said = messages.find(m => m.event_id === done.event_id);
    if (said?.type === 'assistant_message') for (const r of said.report_tickets ?? []) if (r.state === 'awaiting') this.open(verdictCard(r));
  }
  private async onEvent(event: SseEvent): Promise<void> {
    // 终端前的人在和眼前这一条说话：别的对话里的话、步骤、状态不混进来，只记着，切过去时用。
    const { conv = MAIN_CONV } = event.data as { conv?: string };
    if (this.screen) this.hear(event, conv);
    if (!this.pipe && CHAT.has(event.type)) {
      if (conv !== this.conv) return;
      if (this.arriving) { this.arriving.missed ||= event.type === 'chat.done' || event.type === 'agent.status'; return; }
    }
    if (event.type === 'chat.done') await this.onDone(event.data as ChatDone);
    else if (event.type === 'task.updated') this.onTask(event.data as TaskView);
    else if (event.type === 'plan.updated') { const plan = event.data as PlanView; this.plans.set(plan.id, plan); this.ui.plan(plan); }
    else if (event.type === 'inbox.added' || event.type === 'inbox.resolved') await this.refreshInbox();
    else if (event.type === 'chat.sys') this.ui.sys((event.data as { text: string }).text);
    // 不等它读完：这几样变得勤，后面的字不该跟着慢。
    else if (this.screen) this.reread(event).catch((error: unknown) => { this.report(error); });
  }
  private hear(event: SseEvent, conv: string): void {
    if (event.type === 'chat.done') this.heard.delete(conv);
    if (event.type !== 'chat.delta' && event.type !== 'agent.step') return;
    const heard = this.heard.get(conv);
    if (heard?.[0] && turnOf(heard[0]) === turnOf(event)) heard.push(event); else this.heard.set(conv, [event]);
  }
  /** 只有终端界面用的几样变了：重读好再告诉它。 */
  private async reread(event: SseEvent): Promise<void> {
    if (event.type === 'brain.changed') await this.readBrain();
    else if (event.type === 'conversations.changed' || event.type === 'bots.changed') await this.readConvs();
    else if (event.type === 'task-panel.updated') this.panel = event.data as PanelSnapshot;
    else if (event.type === 'worker.event') {
      const e = event.data as WorkerEvent;
      const task = [...this.tasks.values()].find(t => t.assignment_ids.includes(e.assignment_id));
      if (task && !task.events.some(x => x.id === e.id)) task.events = [...task.events, e].slice(-EVENTS_KEPT);
    }
    this.ui.event?.(event);
  }
  // 事件流一断（core 停了）就结束会话。
  private async listen(): Promise<void> {
    for await (const event of stream(this.link, this.abort.signal)) {
      // 循环兜底：一条事件处理坏了记一行，接着听。
      try { await this.onEvent(event); } catch (error) { this.report(error); }
    }
    this.lost();
  }
  // 收工只在交互模式下自己盯；管道模式在读行的间隙和读完时等。
  private async watch(): Promise<void> {
    while (this.exitCode === null && !this.pipe) {
      await delay(POLL_MS);
      try {
        const round = this.round;
        if (round && !round.done && [...round.cards].every(ref => !this.cards.get(this.numberOf.get(ref) ?? 0)?.blocks) && await this.quiet()) this.finish();
      } catch (error) { this.report(error); }
    }
  }

  // 元在不在做事（不看卡）：在想、有没处理的话、任务在跑或在派、做完了还没汇报、刚受阻卡还没到。
  private async quiet(): Promise<boolean> {
    const conv = this.round?.conv ?? this.conv;
    const status = await this.status(conv);
    const m = await get<MessagesResponse>(this.link, this.at('/api/messages?limit=50', conv));
    const r = await get<TasksResponse>(this.link, '/api/tasks'); const { tasks } = r;
    this.noteReports(m.messages);
    if (status.state !== 'idle' || m.pending.length > 0) return false;
    // 清单还在跑：步骤之间票会有一拍全停着（等判、等补开工），不算做完。
    if (plansOf(r).some(plan => plan.status === 'active')) return false;
    if (tasks.some(t => t.ticket_status === 'open' || t.ticket_status === 'running' || t.waiting_on === 'delegating'
      || (this.ended.has(t.id) && (t.outcome === 'done' || t.outcome === 'end') && t.report_mode !== 'mute' && !this.reported.has(t.id) && !t.plan?.held))) return false;
    if (!tasks.some(t => t.waiting_on === 'blocked')) { this.blockedSince = 0; return true; }
    this.blockedSince ||= Date.now();
    return Date.now() - this.blockedSince >= CARD_GRACE_MS;
  }
  // 元答完了主人说的话：没有在跑的一轮，也没有没处理的话。
  private async answered(): Promise<boolean> {
    const status = await this.status();
    const m = await get<MessagesResponse>(this.link, '/api/messages?limit=50');
    this.noteReports(m.messages);
    return status.turn_id === null && m.pending.length === 0;
  }
}
