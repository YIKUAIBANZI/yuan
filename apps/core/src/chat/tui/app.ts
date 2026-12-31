// 终端界面本身：把会话里发生的事摆成一屏，把按键变成动作。只认 render(width) 和 key(data)，不碰真终端。
import { isKeyRelease, matchesKey, visibleWidth, type Component } from '@earendil-works/pi-tui';
import { aboutPrefix, dayWord, MAIN_CONV } from '@yuan/shared';
import type { AgentStatus, AgentStep, ChatDelta, ChatDone, PlanView, TaskView } from '@yuan/shared';
import { failText, type SseEvent } from '../client.ts';
import type { Arrival, ChatUi, Session, Wrap } from '../session.ts';
import { brainWords, cardActions, houseWords, phaseOf, type Action, type Card, type Phase } from '../view.ts';
import { banner, type BannerData } from './banner.ts';
import { planBlock, taskBlock, taskEnd, working } from './live.ts';
import { cardPanel, foldedCard } from './panel.ts';
import { switching, type Catalog, type Prompt } from './prompt.ts';
import { Switcher, type Listing } from './switcher.ts';
import { TaskPanel, type Aim } from './tasks.ts';
import { cut, duration, fit, oneLine, spread } from './text.ts';
import { GLYPH, WORDS, type Theme, type Tone } from './theme.ts';
import { Transcript } from './transcript.ts';

export type Screen = { rows(): number; requestRender(): void };
export const FRAME_MS = 250;
/** 等主人开口时，隔这么多帧眨一下眼。 */
const BLINK_EVERY = 18;
/** 状态行里对话的名字最多占几格。 */
const TITLE_WIDTH = 24;

export class App implements Component, ChatUi {
  session!: Session;
  /** 主人要走了。 */
  readonly left: Promise<void>;
  private readonly theme: Theme; private readonly prompt: Prompt; private readonly catalog: Catalog; private readonly screen: Screen; private readonly version: string;
  private readonly transcript: Transcript;
  private readonly tasks: TaskPanel; private readonly switcher: Switcher;
  /** 说了第一句以后开场那块不再变：它会滚到屏幕上面去。 */
  private opening: BannerData | null = null;
  private status: AgentStatus | null = null;
  /** 元从什么时候开始忙；话发出去、那边还没动静时也算。 */
  private busySince: number | null = null;
  /** 每一轮从什么时候开始忙：换走再回来，秒数接着走。 */
  private readonly since = new Map<string, number>();
  private stopping = false;
  private readonly livePlans = new Set<string>();
  /** 这次会话里动过的任务。早就停在那等主人的旧任务不占地方。 */
  private readonly touched = new Set<string>();
  /** 眼前那张要处理的卡：at 是选到第几个动作，-1 是没选。 */
  private readonly front = { n: 0, at: -1, folded: false };
  /** 输入框里这一句改发给哪件任务。 */
  private aim: Aim | null = null;
  /** 上一个对话，和各条对话里没发出去的字。 */
  private previous: string | null = null;
  private readonly drafts = new Map<string, string>();
  /** 眼前这条叫什么：它被归档以后还要说得出名字。 */
  private hereName = '';
  /** 点过、还没有结果的卡。 */
  private readonly sending = new Set<number>();
  private frame = 0;
  private now = Date.now();
  /** 上一次画的时候，活的那一块到底部一共几行。 */
  private below = 0;
  /** 上一次画的一共几行。 */
  private height = 0;
  private blinking = false;
  private closing = false;
  private leave = () => {};

  constructor(o: { theme: Theme; prompt: Prompt; catalog: Catalog; screen: Screen; version: string }) {
    this.theme = o.theme; this.prompt = o.prompt; this.catalog = o.catalog; this.screen = o.screen; this.version = o.version;
    this.transcript = new Transcript(o.theme);
    this.switcher = new Switcher(o.theme, o.catalog, () => this.session);
    this.tasks = new TaskPanel(o.theme, {
      session: () => this.session, run: work => { this.run(work); }, changed: () => { this.changed(); }, told: (...said) => { this.told(...said); },
      go: conv => { this.run(this.enter(conv)); }, aim: aim => { this.aim = aim; this.tasks.close(); },
    });
    this.left = new Promise(resolve => { this.leave = resolve; });
    this.prompt.onSubmit = (text) => { this.run(this.submit(text)); };
    this.prompt.onChange = (text) => { this.typed(text); };
  }

  // ── 会话里发生的事 ──
  ready(): void {
    for (const plan of this.session.plans.values()) if (plan.status === 'active') this.livePlans.add(plan.id);
    this.run(this.session.status().then((status) => { this.onStatus(status); this.changed(); }));
    this.run(this.catalog.refresh());
    this.changed();
  }
  card(): void { this.changed(); }
  closed(n: number): void { this.sending.delete(n); this.changed(); }
  task(t: TaskView, prev: Phase | undefined): void {
    this.touched.add(t.id);
    // 清单里的步骤跟着清单走，不另起一行；早就结束、刚被收下或丢掉分支的也不报。
    if (phaseOf(t) === 'ended' && prev !== 'ended' && !t.plan && t.accepted_at === null && t.branch_discarded_at === null) this.transcript.note(...taskEnd(t, Date.now(), this.session.workerName, this.theme));
    this.changed();
  }
  plan(plan: PlanView): void {
    if (plan.status === 'active') this.livePlans.add(plan.id);
    else if (this.livePlans.delete(plan.id)) this.transcript.rows(width => planBlock(plan, this.session.workerName, width, this.theme));
    this.changed();
  }
  done(done: ChatDone): void { this.transcript.done(done); this.rest(); this.changed(); }
  acted(n: number, label: string, failure?: string): void {
    const card = this.session.cards.get(n);
    // 打字回答的那句已经摆在对话里了。
    if (failure !== undefined || label !== WORDS.answer) this.told(card ? taskTitle(this.session, card) : '', label, failure);
  }
  private told(title: string, label: string, failure?: string): void {
    if (failure !== undefined) this.transcript.note(this.theme.tone('bad', GLYPH.failed), `${oneLine(title)} · ${this.theme.tone('bad', `${label} · ${failure}`)}`);
    else this.transcript.note(this.theme.tone('dim', GLYPH.step), this.theme.tone('dim', `${oneLine(title)} · ${label} · ${WORDS.receipt}`));
    this.changed();
  }
  /** 只是闲聊的一轮不印收工。 */
  wrap(w: Wrap): void { this.rest(); if (w.cards || w.tasks.length) this.transcript.note(' ', this.theme.tone('dim', [WORDS.wrap, duration(w.ms), ...(w.cards ? [`出过 ${w.cards} 张卡`] : [])].join(' · '))); this.changed(); }
  sys(text: string): void { this.transcript.note(' ', this.theme.tone('dim', text)); this.changed(); }
  bad(text: string): void { this.transcript.note(this.theme.tone('bad', GLYPH.failed), this.theme.tone('bad', text)); this.changed(); }
  event(e: SseEvent): void {
    if (e.type === 'chat.delta') this.transcript.delta(e.data as ChatDelta);
    else if (e.type === 'agent.step') this.transcript.step(e.data as AgentStep);
    else if (e.type === 'agent.status') this.onStatus(e.data as AgentStatus);
    else if (e.type === 'conversations.changed') this.checkHere();
    this.changed();
  }
  private onStatus(status: AgentStatus): void {
    // turn_id 是空的那种「工作中」说的是后台的任务，不是元在答话。
    const was = this.status?.turn_id ?? null;
    this.status = status;
    if (status.turn_id !== null) { this.busySince ??= this.since.get(status.turn_id) ?? Date.now(); this.since.set(status.turn_id, this.busySince); }
    else if (was !== null) this.busySince = null;
  }

  // ── 主人按的键 ──
  /** 返回 true 是这一下已经用掉了，不再给输入框。 */
  key(data: string): boolean {
    if (isKeyRelease(data)) return false;
    const used = this.press(data);
    if (used) this.changed();
    return used;
  }
  private press(data: string): boolean {
    const blank = this.prompt.getText() === '';
    if (matchesKey(data, 'ctrl+c')) {
      if (blank) this.leave(); else this.prompt.setText('');
      return true;
    }
    if (matchesKey(data, 'shift+tab')) { if (this.previous !== null && this.session.convs.some(c => c.id === this.previous)) this.run(this.enter(this.previous)); return true; }
    if (blank && matchesKey(data, 'tab')) { this.tasks.toggle(); return true; }
    if (blank && this.tasks.open && this.tasks.press(data)) return true;
    const listing = this.listing();
    if (listing && this.pressListing(listing, data)) return true;
    // 只有一个 @ 和几个字、又谁都对不上：打错了，不当成一句话发出去。
    if (!listing && !this.aim && switching(this.prompt.getText()) !== null && matchesKey(data, 'enter')) return true;
    if (this.prompt.isShowingAutocomplete()) return false;
    if (matchesKey(data, 'escape')) return this.back();
    if (!blank) return false;
    const step = matchesKey(data, 'up') ? -1 : matchesKey(data, 'down') ? 1 : 0;
    const enter = matchesKey(data, 'enter');
    if (!step && !enter) return false;
    const n = this.frontCard();
    const card = this.session.cards.get(n);
    if (!card) return false;
    if (this.front.folded) { if (!step) return false; this.front.folded = false; return true; }
    const actions = cardActions(card);
    if (step) this.front.at = move(this.front.at, step, actions.length);
    else this.choose(n, actions[this.front.at]);
    return true;
  }
  private typed(text: string): void {
    this.switcher.typed();
    if (text === '') return;
    this.front.at = -1;
    // 一开口打字，列表就让开。
    this.tasks.close();
    if (text === '@') this.run(this.catalog.refresh().then(() => { this.changed(); }));
  }
  /** 输入框下面该摆的对话列表；正给一件任务写话时 @ 只是字。 */
  private listing(): Listing | null { return this.aim ? null : this.switcher.list(this.prompt.getText(), this.previous); }
  private pressListing(l: Listing, data: string): boolean {
    const row = l.rows[l.at]; const step = matchesKey(data, 'up') ? -1 : matchesKey(data, 'down') ? 1 : 0; const enter = matchesKey(data, 'enter');
    if (step) this.switcher.move(l, step);
    else if (matchesKey(data, 'escape')) this.prompt.setText('');
    else if (enter && row?.conv !== undefined) { this.prompt.setText(''); this.run(this.enter(row.conv)); }
    else if (enter || matchesKey(data, 'tab')) { if (row?.mention) this.prompt.setText(`@${row.mention} `); }
    else return false;
    return true;
  }
  /** Esc 一次只退一层。 */
  private back(): boolean {
    if (this.tasks.open) this.tasks.back();
    else if (this.aim) this.aim = null;
    else if (this.front.at >= 0) this.front.at = -1;
    else if (this.busySince !== null) this.run(this.stop());
    else if (this.frontCard() && !this.front.folded) this.front.folded = true;
    else return false;
    return true;
  }
  private choose(n: number, action: Action | undefined): void {
    if (action && 'call' in action) this.run(this.send(n, () => this.session.act(n, action.label, action.call)));
  }
  /** 一张卡点一次：收到结果之前再按不重发。 */
  private async send(n: number, act: () => Promise<boolean>): Promise<void> {
    if (this.sending.has(n)) return;
    this.sending.add(n); this.changed();
    try { if (await act()) await this.session.refreshInbox(); }
    finally { this.sending.delete(n); this.front.at = -1; this.changed(); }
  }

  private async submit(raw: string): Promise<void> {
    const text = raw.trim();
    if (text === '') return;
    if (text === '/quit') { this.leave(); return; }
    this.prompt.addToHistory(text);
    const n = this.frontCard(); const card = this.answering();
    const { aim } = this;
    this.freeze();
    if (aim) { this.aim = null; await this.sendTo(aim, text); }
    // 点了名的是要派活，不当成对眼前那张卡的回答。
    else if (card && !text.startsWith('/') && this.catalog.sendsTo(text) === null) {
      const call = card.answer(text);
      this.transcript.owner(text, `${WORDS.answer} · ${card.title}`);
      await this.send(n, () => this.session.act(n, WORDS.answer, call));
    } else {
      this.transcript.owner(text);
      this.wait();
      if (!await this.session.say(text)) this.rest();
    }
    this.changed();
  }
  /** 给一件任务的话：在做的补给工人；结束了的和看板一样，回主线跟元说。 */
  private async sendTo(aim: Aim, text: string): Promise<void> {
    if ('about' in aim) {
      await this.enter(MAIN_CONV);
      this.transcript.owner(text, aim.to); this.wait();
      if (!await this.session.say(`${aboutPrefix(aim.about)}${text}`, { about: aim.about })) this.rest();
      return;
    }
    this.transcript.owner(text, aim.to); this.changed();
    const r = await this.session.send(aim.call(text));
    if (!r.ok) this.told(aim.title, aim.to.split(' · ')[0] as string, `${r.status} ${failText(r)}`);
  }

  // ── 换对话 ──
  private async enter(conv: string): Promise<void> {
    const from = this.session.conv;
    if (conv === from) return;
    this.freeze();
    const text = this.prompt.getText();
    this.drafts.set(from, switching(text) === null ? text : '');
    this.previous = from; this.status = null; this.busySince = null; this.aim = null; this.tasks.close();
    this.hereName = this.session.titleOf(conv);
    this.transcript.leave(); this.transcript.divider(this.hereName);
    const arriving = this.session.enter(conv, a => { this.arrive(a); });
    this.prompt.setText(this.drafts.get(conv) ?? '');
    this.changed();
    await Promise.all([arriving, this.catalog.refresh()]);
  }
  private arrive({ said, live, status }: Arrival): void {
    const old = said.some(m => dayWord(m.occurred_at) !== '今天'); let day = '';
    for (const m of said) {
      const word = dayWord(m.occurred_at);
      if (old && word !== day) this.transcript.day(word);
      day = word;
      if (m.type === 'user_message') this.transcript.owner(m.text); else this.transcript.said(m.text);
    }
    for (const e of live) this.event(e);
    this.onStatus(status); this.changed();
  }
  /** 眼前这条在别处被归档了：回到元。 */
  private checkHere(): void {
    const { here, conv, titleOf } = this.session;
    if (here()) { this.hereName = titleOf(conv); return; }
    const gone = this.hereName;
    this.run(this.enter(MAIN_CONV)); this.previous = null;
    this.sys(`「${gone}」已归档`);
  }
  /** 从命令行带来的第一句。 */
  first(text: string): Promise<void> { return this.submit(text); }
  private wait(): void { this.busySince ??= Date.now(); this.changed(); }
  /** 没有在跑的一轮就不转了。 */
  private rest(): void { if (!this.status?.turn_id) this.busySince = null; }
  private async stop(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    // 停下来以后元自己会说一句，这里不另印。
    try { await this.session.stop(); } finally { this.stopping = false; this.changed(); }
  }
  private run(work: Promise<void>): void { work.catch((error: unknown) => { this.session.report(error); }); }

  // ── 画 ──
  /** 每一帧叫一次：在动的才重画。滚到屏幕上面去的不动它，不然终端每秒整屏重刷。 */
  tick(): void {
    this.frame++;
    this.blink();
    if (this.below > this.screen.rows()) return;
    if (this.busySince === null && (this.frame % (1000 / FRAME_MS) !== 0 || !this.liveTasks().length)) return;
    this.now = Date.now();
    this.screen.requestRender();
  }
  /** 只在开场那块还整个露着时眨：滚上去了再改它，终端要整屏重刷。 */
  private blink(): void {
    const blinking = this.opening === null && this.height <= this.screen.rows() && this.frame % BLINK_EVERY === 0;
    if (blinking === this.blinking) return;
    this.blinking = blinking;
    this.screen.requestRender();
  }
  /** 外面叫停（终端关了、被 kill）。 */
  quit(): void { this.leave(); }
  /** 退出时叫：只留开场和对话，输入框、卡和活的那块都收掉。 */
  close(): void { this.closing = true; this.blinking = false; }
  recolor(): void { this.transcript.repaint(); this.prompt.borderColor = this.theme.editor.borderColor; this.changed(); }
  invalidate(): void { this.transcript.repaint(); }

  render(width: number): string[] {
    const { theme } = this;
    // 输入框两边各留 2 格，剩下的摆不下一个中文字，折行会没完。
    if (width < 6) return [];
    const top = [...banner(this.opening ?? this.bannerData(), width, theme), ''];
    const talk = this.transcript.render(width);
    if (this.closing) return talk.length ? [...top, ...talk] : top;

    const live = this.liveLines(width); const listing = this.listing();
    this.prompt.target = this.targetOf(listing);
    const input = this.prompt.render(width); const above = live.length ? [...live, ''] : [];
    // 框的两条边、状态行各占一行，再留一行不顶到头。
    const room = this.screen.rows() - above.length - input.length - 4;
    const panel = this.tasks.open ? this.tasks.render(width, Math.max(1, room)) : this.panelLines(width);
    const foot = listing ? this.switcher.render(listing, width, Math.max(1, room + 2 - panel.length)) : [this.statusLine(width)];
    const under = [...above, ...panel, ...input, ...foot];
    this.below = under.length;
    const lines = [...top, ...talk, ...(talk.length ? [''] : []), ...under];
    this.height = lines.length;
    return lines;
  }
  private changed(): void { this.now = Date.now(); this.screen.requestRender(); }
  private freeze(): void { this.blinking = false; this.opening ??= this.bannerData(); }

  private bannerData(): BannerData {
    return { name: this.session.name, version: this.version, brain: this.brain(), counts: this.counts().map(([, text]) => text), shut: this.blinking || !this.session.brain };
  }
  /** 眼前这条对话是谁在答：bot 能自己挑一家，没挑或那家用不了就跟元。 */
  private brain(): string[] {
    const { brain, bots } = this.session; const here = this.session.here();
    if (!brain) return [WORDS.connecting];
    if (here?.agent) return houseWords(brain, here.agent.id, here.agent) ?? [here.agent.label];
    const pick = bots.find(b => b.id === here?.bot?.id)?.brain;
    const usable = pick && brain.brains.some(b => b.id === pick.brain && !b.unavailable && !b.off);
    return (usable && houseWords(brain, pick.brain, pick)) || brainWords(brain);
  }
  private counts(): [Tone, string][] {
    const { todo, going } = this.tasks.counts();
    return [...(todo ? [['warm', `${todo} 件${WORDS.inbox}`] as [Tone, string]] : []), ...(going ? [['dim', `${going} 件${WORDS.running}`] as [Tone, string]] : [])];
  }
  private statusLine(width: number): string {
    const right = this.counts().map(([tone, text]) => this.theme.tone(tone, text)).join(this.theme.tone('dim', ' · '));
    const room = width - visibleWidth(right) - 4;
    // 名字再长也留着，截短了把后面让给大脑。
    const [name, ...rest] = fit([cut(oneLine(this.session.titleOf(this.session.conv)), Math.max(0, Math.min(room, TITLE_WIDTH))), ...this.brain()], room);
    if (name === undefined) return spread('', right, width);
    return spread(`  ${this.theme.tone('brand', name)}${this.theme.tone('dim', rest.map(w => ` · ${w}`).join(''))}`, right, width);
  }
  private liveTasks(): TaskView[] {
    const { tasks } = this.session;
    return [...tasks.values()].filter(t => phaseOf(t) !== 'ended' && !(t.plan && this.livePlans.has(t.plan.id)) && (phaseOf(t) !== 'waiting' || this.touched.has(t.id)));
  }
  private liveLines(width: number): string[] {
    const plans = this.tasks.open ? [] : [...this.livePlans].flatMap(id => { const plan = this.session.plans.get(id); return plan ? planBlock(plan, this.session.workerName, width, this.theme) : []; });
    const lines = [...plans, ...taskBlock(this.tasks.open ? [] : this.liveTasks(), this.now, this.session.workerName, width, this.theme)];
    if (this.busySince === null) return lines;
    const word = this.stopping ? WORDS.stopping : this.transcript.streaming ? WORDS.write : this.status?.turn_id && this.status.state === 'work' ? this.status.doing ?? WORDS.think : WORDS.think;
    return [...lines, ...(lines.length ? [''] : []), working(word, this.now - this.busySince, this.frame, width, this.theme)];
  }
  private panelLines(width: number): string[] {
    const { theme } = this;
    const n = this.frontCard(); const card = this.session.cards.get(n);
    if (!card) return [];
    const all = this.blocking();
    if (this.front.folded) return [foldedCard({ card, total: all.length }, width, theme)];
    return cardPanel({ card, labels: cardActions(card).map(a => a.label), at: this.front.at, order: all.findIndex(([id]) => id === n) + 1, total: all.length, sending: this.sending.has(n) }, width, theme);
  }
  private targetOf(listing: Listing | null): string | null {
    if (this.aim) return this.aim.to;
    const text = this.prompt.getText();
    const sends = !listing && text.includes('@') ? this.catalog.sendsTo(text) : null;
    if (sends !== null) return `${WORDS.sendTo} ${sends}`;
    if (!this.tasks.open && this.answering()) return WORDS.answer;
    return this.session.conv === MAIN_CONV ? null : this.session.titleOf(this.session.conv);
  }

  /** 打的字算回答的那张卡。只在元这里算：卡是元这边的事，换到别的对话打的字是说给那边听的。 */
  private answering(): (Card & Required<Pick<Card, 'answer'>>) | undefined {
    const card = this.session.cards.get(this.frontCard());
    return card?.answer && !this.front.folded && this.session.conv === MAIN_CONV ? { ...card, answer: card.answer } : undefined;
  }
  private blocking(): [number, Card][] { return [...this.session.cards]; }
  /** 眼前那张；换了一张就从没选中、摊开的样子重来。没有是 0。 */
  private frontCard(): number {
    const cards = this.blocking();
    const n = cards.some(([id]) => id === this.front.n) ? this.front.n : cards[0]?.[0] ?? 0;
    if (n !== this.front.n) Object.assign(this.front, { n, at: -1, folded: false });
    return n;
  }
}

/** 从没选中开始：往下是第一个，往上是最后一个；到头了绕回去。 */
const move = (at: number, step: number, count: number): number => at < 0 ? (step > 0 ? 0 : count - 1) : (at + step + count) % count;
const taskTitle = (s: Session, card: Card): string => s.items.find(i => i.id === card.ref)?.context?.task_title ?? card.title;
