// Tab 打开的任务列表：分组、状态词、能做的事都和看板任务栏同一份（shared 的 task-state）。进一件任务能处理它挂着的卡，也能直接动它。
import { matchesKey, wrapTextWithAnsi } from '@earendil-works/pi-tui';
import {
  approvalVerb, awaitingDone, canFinish, clockTime, convTitle, groupTasks, markOf, PANEL_DAYS, panelDay, projectTaskLists, removedFrom, shortTime, statusOf, stepEntries, takeoverNote,
  taskEndedAt, taskVerbs, ticketOf, waitWord, workLine,
} from '@yuan/shared';
import type { ConversationView, InboxItem, Mark, MessageAbout, PlanView, TakeoverResponse, TaskView } from '@yuan/shared';
import { failText } from '../client.ts';
import type { Session } from '../session.ts';
import { cardActions, planRows, verdictCard, wordingOf, type Call, type Card } from '../view.ts';
import { doerOf, planBlock, since } from './live.ts';
import { box, choices } from './panel.ts';
import { around, fit, oneLine, spread } from './text.ts';
import { GLYPH, WORDS, type Theme, type Tone } from './theme.ts';

/** 输入框里这一句改发给一件任务。to 写在上沿；about 是已经结束的，和看板一样回主线跟元说。 */
export type Aim = { to: string; title: string } & ({ call: (text: string) => Call } | { about: MessageAbout });
export type Ports = {
  session(): Session;
  go(conv: string): void;
  aim(aim: Aim): void;
  /** 一个动作有了结果；failure 有值是 core 没答应的原话。 */
  told(title: string, label: string, failure?: string): void;
  run(work: Promise<void>): void;
  changed(): void;
};

/** right 是行尾几样，要紧的在前，窄了从后面丢。step 是清单底下正在做的一步。 */
type Row = { key: string; group: string; mark: string; title: string; right: [Tone, string][]; step?: true };
type Act = { key: string; label: string; run: () => void };
type Page = { title: string; body: string[]; acts: Act[] };

const LINES_SHOWN = 16;
const STEPS_SHOWN = 3;
const MARKS: Record<Mark, [Tone, string]> = {
  run: ['brand', GLYPH.running], stuck: ['warm', GLYPH.running], wait: ['warm', GLYPH.running], review: ['dim', GLYPH.done], ok: ['good', GLYPH.done], bad: ['bad', GLYPH.failed],
  paused: ['dim', GLYPH.paused], todo: ['dim', GLYPH.pending], drop: ['dim', GLYPH.pending], seen: ['dim', GLYPH.done],
};

export class TaskPanel {
  open = false;
  private readonly theme: Theme; private readonly ports: Ports;
  /** 列表里选中的那件，按它是谁记；它不在了就停在原来的位置附近。 */
  private at = ''; private near = 0;
  /** 点进去的那件，和里面选中的动作；没选过是 null。 */
  private one: string | null = null;
  private act: string | null = null;
  /** 换工人的名单。 */
  private hands: TakeoverResponse['options'] | null = null;
  /** 发出去、还没有结果的那个动作。 */
  private sending: string | null = null;
  constructor(theme: Theme, ports: Ports) { this.theme = theme; this.ports = ports; }

  toggle(): void { if (this.open) this.close(); else { this.open = true; this.at = ''; this.near = 0; } }
  close(): void { this.open = false; this.enter(null); }
  /** 退一层。 */
  back(): void { if (this.hands) { this.hands = null; this.act = null; } else if (this.one !== null) this.enter(null); else this.close(); }
  press(data: string): boolean {
    const step = matchesKey(data, 'up') ? -1 : matchesKey(data, 'down') ? 1 : 0;
    if (!step && !matchesKey(data, 'enter')) return false;
    const page = this.page(80);
    if (page) {
      const at = page.acts.findIndex(a => a.key === this.act);
      if (step) this.act = page.acts[at < 0 ? (step > 0 ? 0 : page.acts.length - 1) : (at + step + page.acts.length) % page.acts.length]?.key ?? null;
      else if (this.sending === null) page.acts[at]?.run();
      return true;
    }
    const rows = this.rows(); const at = this.index(rows);
    if (!rows.length) return true;
    if (step) this.pick(rows, (at + step + rows.length) % rows.length);
    else { const key = rows[at]?.key ?? ''; if (key.startsWith('conv:')) this.ports.go(key.slice(5)); else if (key) this.enter(key); }
    return true;
  }
  counts(): { todo: number; going: number } {
    const rows = this.rows();
    return { todo: rows.filter(r => r.group === WORDS.inbox).length, going: rows.filter(r => r.group === WORDS.running && !r.step).length };
  }

  /** max 是框里最多几行。 */
  render(width: number, max: number): string[] {
    const { theme } = this; const inner = Math.max(1, width - 4);
    const page = this.page(inner);
    if (page) {
      const at = page.acts.findIndex(a => a.key === this.act);
      const acts = choices(page.acts.map(a => a.label), at, theme).map((line, i) => page.acts[i]?.key === this.sending ? `${line} ${theme.tone('dim', GLYPH.more)}` : line);
      // 矮了先收上面的说明，动作留着。
      const body = page.body.slice(0, Math.max(0, max - acts.length - 1));
      const lines = [...body, ...(body.length && acts.length ? [''] : []), ...acts];
      return box(page.title, around(lines, lines.length - acts.length + Math.max(0, at), max), width, 'line', theme, WORDS.backHint);
    }
    const rows = this.rows(); const at = this.index(rows);
    if (!rows.length) return box(theme.bold(WORDS.tasks), [theme.tone('dim', WORDS.noTasks)], width, 'line', theme);
    const lines: string[] = []; let focus = 0; const heads = new Set(['']);
    for (const [i, row] of rows.entries()) {
      if (row.group !== rows[i - 1]?.group) {
        const head = theme.tone(row.group === WORDS.inbox ? 'warm' : 'dim', row.group);
        heads.add(head); lines.push(...(i ? [''] : []), head);
      }
      if (i === at) focus = lines.length;
      const title = oneLine(row.title); const lead = row.step ? '  ' : '';
      const kept = row.right.slice(0, fit(row.right.map(([, text]) => text), Math.max(0, inner - 20)).length);
      lines.push(spread(i === at ? `${theme.tone('brand', GLYPH.prompt, { bold: true })} ${lead}${row.mark} ${theme.tone('brand', title, { bold: true })}` : `  ${lead}${row.mark} ${title}`,
        kept.map(([tone, text]) => theme.tone(tone, text)).join(theme.tone('dim', ' · ')), inner));
    }
    const shown = around(lines, focus, Math.min(max, LINES_SHOWN));
    // 露到底只剩一个组名的，那一组等往下滚了再露。
    while (heads.has(shown.at(-1) as string)) shown.pop();
    return box(`${theme.bold(WORDS.tasks)} ${theme.tone('dim', `${at + 1}/${rows.length}`)}`, shown, width, 'line', theme, WORDS.openHint);
  }

  private enter(key: string | null): void { this.one = key; this.act = null; this.hands = null; }
  private pick(rows: Row[], i: number): void { this.at = rows[i]?.key ?? ''; this.near = i; }
  private index(rows: Row[]): number {
    const at = rows.findIndex(r => r.key === this.at);
    this.pick(rows, at >= 0 ? at : Math.max(0, Math.min(this.near, rows.length - 1)));
    return this.near;
  }

  // ── 列表 ──
  private rows(now = Date.now()): Row[] {
    const s = this.ports.session();
    const grouped = groupTasks([...s.tasks.values()], s.items); const plans = [...s.plans.values()];
    const { runningPlans, standaloneRunning, ended } = projectTaskLists(grouped, plans, t => t.events);
    const removed = removedFrom(s.panel?.items ?? []);
    const shown = (t: TaskView) => !removed({ kind: 'task', id: t.id }, grouped.itemsOf(t.id));
    const planShown = (p: PlanView) => !removed({ kind: 'plan', id: p.id }, []);
    const talks = s.convs.filter(c => c.task && !removed({ kind: 'conversation', id: c.id }, []));
    const timezone = s.panel?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    const talk = (c: ConversationView, group: string, mark: Mark): Row => ({ key: `conv:${c.id}`, group, mark: this.mark(mark), title: convTitle(c), right: c.doing ? [['dim', oneLine(c.doing)]] : c.last ? [['dim', shortTime(c.last.at)]] : [] });
    const live = (t: TaskView): Row => {
      const { text, stuck } = workLine(t, t.events, now); const status = statusOf(t, []);
      const plain = t.waiting_on === 'paused' || t.pausing || t.switching_to || t.bot || t.status !== 'running';
      const state = plain ? status.text : t.progress ? `${t.progress.done}/${t.progress.total}` : text ?? status.text;
      return { key: `task:${t.id}`, group: WORDS.running, mark: this.mark(markOf(t, [], stuck)), title: t.title, right: rest([[stuck ? 'warm' : 'dim', oneLine(state)], ['dim', this.who(t)], ['dim', since(t, now)]]) };
    };
    return [
      ...grouped.loose.flatMap((item): Row[] => { const card = this.cardOf(item); return card ? [{ key: `card:${item.id}`, group: WORDS.inbox, mark: this.mark('wait'), title: card.title, right: [] }] : []; }),
      ...talks.filter(c => c.status !== 'running').map(c => talk(c, WORDS.inbox, 'wait')),
      ...recent(grouped.pending.filter(shown)).map((t): Row => ({ key: `task:${t.id}`, group: WORDS.inbox, mark: this.mark('wait'), title: t.title, right: rest([['warm', askOf(t, grouped.itemsOf(t.id))], ['dim', this.who(t)]]) })),
      ...runningPlans.filter(p => planShown(p.plan)).flatMap(({ plan, steps }): Row[] => [this.planRow(plan, WORDS.running, 'run', []), ...steps.flatMap(x => x.task ? [{ ...live(x.task), step: true as const }] : [])]),
      ...talks.filter(c => c.status === 'running').map(c => talk(c, WORDS.running, 'run')),
      ...recent(standaloneRunning.filter(shown)).map(live),
      ...ended.filter(e => e.kind === 'task' ? shown(e.task) : planShown(e.plan)).flatMap((e): Row[] => {
        const day = panelDay(e.at, now, timezone); const group = PANEL_DAYS.find(([id]) => id === day)?.[1] ?? '';
        const when: [Tone, string] = ['dim', e.at === null ? '' : day === 'earlier' ? shortTime(e.at, now) : clockTime(e.at)];
        if (e.kind === 'plan') return [this.planRow(e.plan, group, e.terminal ? 'review' : e.plan.status === 'done' ? 'ok' : 'bad', [when])];
        const { text, tone } = statusOf(e.task, []);
        return [{ key: `task:${e.task.id}`, group, mark: this.mark(markOf(e.task, [])), title: e.task.title, right: rest([[tone === 'bad' ? 'bad' : 'dim', oneLine(text)], ['dim', this.who(e.task)], when]) }];
      }),
    ];
  }
  private planRow(plan: PlanView, group: string, mark: Mark, more: [Tone, string][]): Row {
    const { passed, end, rows } = planRows(plan);
    return { key: `plan:${plan.id}`, group, mark: this.mark(mark), title: plan.title, right: rest([['dim', `${WORDS.plan} ${passed}/${rows.length}${end}`], ...more]) };
  }
  private mark(mark: Mark): string { const [tone, glyph] = MARKS[mark]; return this.theme.tone(tone, glyph); }
  private who(t: TaskView): string { return doerOf(t, this.ports.session().workerName); }
  /** 收件箱里这一件在会话里开着的那张卡。 */
  private cardOf(item: InboxItem): Card | undefined { return [...this.ports.session().cards.values()].find(c => c.ref === item.id); }

  // ── 点进去的那件 ──
  /** 没点进去，或者那件已经不在了，返回 null。 */
  private page(inner: number): Page | null {
    if (this.one === null) return null;
    const s = this.ports.session(); const [kind, id] = [this.one.slice(0, this.one.indexOf(':')), this.one.slice(this.one.indexOf(':') + 1)];
    const task = kind === 'task' && s.tasks.get(id); const plan = kind === 'plan' && s.plans.get(id);
    const item = kind === 'card' && s.items.find(i => i.id === id); const card = item && this.cardOf(item);
    const page = task ? this.taskPage(task, inner) : plan ? this.planPage(plan, inner) : card ? { title: this.theme.tone('warm', WORDS.inbox, { bold: true }), body: this.cardBody(card, inner), acts: this.cardActs(card, card.title) } : null;
    if (!page) this.enter(null);
    return page;
  }
  private taskPage(t: TaskView, inner: number): Page {
    const s = this.ports.session(); const { theme } = this; const now = Date.now();
    const items = s.items.filter(i => ticketOf(i) === t.id); const { group, text } = statusOf(t, items); const work = workLine(t, t.events, now);
    const ended = taskEndedAt(t, t.events);
    const facts = group === 'ended' ? [this.who(t), text, ended ? shortTime(ended, now) : ''] : [this.who(t), since(t, now), t.progress ? `${t.progress.done}/${t.progress.total}` : ''];
    const title = `${this.mark(markOf(t, items, work.stuck))} ${theme.bold(oneLine(t.title))} ${theme.tone('dim', facts.filter(Boolean).join(' · '))}`;
    if (this.hands) return { title, body: [], acts: this.hands.map(o => ({ key: o.worker, label: [s.workerName(o.worker), takeoverNote(o)].filter(Boolean).join(' · '), run: () => { this.handOver(t, o.worker); } })) };

    const card = items.map(i => this.cardOf(i)).find(c => c !== undefined);
    const steps = stepEntries(t.events).map(e => oneLine(e.text));
    const doing = group === 'running' ? t.status === 'running' && t.waiting_on !== 'paused' && !t.pausing ? work.text : text : null;
    if (doing !== null && steps.at(-1) === oneLine(doing)) steps.pop();
    const body = card && group === 'pending' ? this.cardBody(card, inner) : [
      ...steps.slice(-STEPS_SHOWN).map(x => theme.tone('dim', `${GLYPH.step} ${x}`)),
      ...(doing === null ? [] : [`${this.mark(markOf(t, items, work.stuck))} ${oneLine(doing)}`]),
      ...(group === 'pending' ? [theme.tone('warm', oneLine(text))] : []),
      ...(t.outcome === 'failed' ? wrapTextWithAnsi(theme.tone('bad', wordingOf(t)), inner) : []),
    ];
    return { title, body, acts: [...(card ? this.cardActs(card, t.title) : []), ...this.taskActs(t, items, card)] };
  }
  private taskActs(t: TaskView, items: InboxItem[], card: Card | undefined): Act[] {
    const at = (verb: string): Call => ({ method: 'POST', path: `/api/tasks/${encodeURIComponent(t.id)}/${verb}` });
    // 卡上已经有同一个动作的，不列两遍。
    const onCard = new Set(card ? cardActions(card).map(a => a.label) : []);
    return taskVerbs(t, canFinish(t, items)).filter(v => !onCard.has(v.label)).map(({ id, label }): Act => {
      const send = (call: Call) => () => { this.send(id, t.title, label, call); };
      if (id === 'accept') return { key: id, label, run: send(verdictCard(t).keys[0]?.call('') as Call) };
      if (id === 'switch') return { key: id, label, run: () => { this.ports.run(this.readHands(t)); } };
      if (id === 'say') return { key: id, label, run: () => { this.ports.aim(this.aimAt(t, label, card)); } };
      return { key: id, label, run: send(at(id === 'stop' ? 'cancel' : id)) };
    });
  }
  /** 工人正等着回答的，这句就是回答；在做的补给工人；结束了的跟元说。 */
  private aimAt(t: TaskView, label: string, card: Card | undefined): Aim {
    const to = (word: string) => ({ to: `${word} · ${t.title}`, title: t.title });
    if (card?.answer) return { ...to(WORDS.answer), call: card.answer };
    const word = label.replace(GLYPH.more, '');
    if (t.ticket_status === 'ended') return { ...to(word), about: { kind: 'task', id: t.id, title: t.title } };
    return { ...to(word), call: text => ({ method: 'POST', path: `/api/tasks/${encodeURIComponent(t.id)}/steer`, body: { text } }) };
  }
  private planPage(plan: PlanView, inner: number): Page {
    const [head = '', ...body] = planBlock(plan, this.ports.session().workerName, inner, this.theme); const at = `/api/plans/${encodeURIComponent(plan.id)}`;
    const last = plan.status === 'active' ? undefined : [...this.ports.session().tasks.values()].find(t => t.plan?.id === plan.id && awaitingDone(t));
    const act = (key: string, label: string, call: Call): Act => ({ key, label, run: () => { this.send(key, plan.title, label, call); } });
    return { title: head, body, acts: [
      ...(last ? [act('accept', '标记为已完成', verdictCard(last).keys[0]?.call('') as Call)] : []),
      ...(plan.status === 'stopped' ? [act('resume', '继续', { method: 'POST', path: `${at}/resume` })] : []),
      ...(plan.status === 'active' ? [act('stop', '停止清单', { method: 'POST', path: `/api/privileged/plans/${encodeURIComponent(plan.id)}/cancel`, nonce: `/api/privileged/plans/${encodeURIComponent(plan.id)}/nonce` })] : []),
    ] };
  }
  private cardBody(card: Card, inner: number): string[] {
    return [...wrapTextWithAnsi(card.title, inner).map(line => this.theme.bold(line)), ...card.detail.flatMap(text => wrapTextWithAnsi(text, Math.max(1, inner - 2)).map(line => `  ${line}`))];
  }
  private cardActs(card: Card, title: string): Act[] {
    return cardActions(card).flatMap((a): Act[] => { const key = `${card.ref}:${a.label}`; return 'call' in a ? [{ key, label: a.label, run: () => { this.send(key, title, a.label, a.call, () => this.ports.session().refreshInbox()); } }] : []; });
  }

  // ── 发出去 ──
  /** 收到结果之前再按不重发。 */
  private send(key: string, title: string, label: string, call: Call, then?: (body: unknown) => Promise<void> | void): void {
    this.sending = key;
    this.ports.run((async () => {
      try {
        const r = await this.ports.session().send(call);
        this.ports.told(title, label, r.ok ? undefined : `${r.status} ${failText(r)}`);
        if (r.ok) { this.act = null; await then?.(r.body); }
      } finally { this.sending = null; this.ports.changed(); }
    })());
  }
  private async readHands(t: TaskView): Promise<void> {
    const r = await this.ports.session().send({ method: 'GET', path: `/api/tasks/${encodeURIComponent(t.id)}/takeover` });
    if (!r.ok) { this.ports.told(t.title, '更换工人', `${r.status} ${failText(r)}`); return; }
    if (this.one !== `task:${t.id}`) return;
    this.hands = (r.body as TakeoverResponse).options; this.act = null; this.ports.changed();
  }
  /** 换人后可能是另一张票，跟过去看。 */
  private handOver(t: TaskView, worker: string): void {
    this.send(worker, t.title, `更换工人 ${this.ports.session().workerName(worker)}`, { method: 'POST', path: `/api/tasks/${encodeURIComponent(t.id)}/takeover`, body: { worker } },
      body => { if (this.one === `task:${t.id}`) this.enter(`task:${(body as { ticket_id: string }).ticket_id}`); });
  }
}

const rest = (right: [Tone, string][]): [Tone, string][] => right.filter(([, text]) => text !== '');
/** 刚派出去的在前，和看板一样。 */
const recent = (tasks: TaskView[]): TaskView[] => [...tasks].sort((a, b) => (b.started_at ?? '9').localeCompare(a.started_at ?? '9'));
/** 等主人做什么：批准写要批的那件事，别的用看板行上的词。 */
const askOf = (t: TaskView, items: InboxItem[]): string => { const [first] = items; return (first && approvalVerb(first)) ?? waitWord(first) ?? oneLine(statusOf(t, items).text); };
