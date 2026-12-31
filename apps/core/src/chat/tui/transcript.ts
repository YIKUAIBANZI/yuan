// 对话那一段：只往下长。主人的话、元的回复（边出边显示）、一轮里的步骤、任务和清单的结局。
// 已经印出去的行尽量不改：改到屏幕上面去，终端只能整屏重画，会冲掉主人往回翻的位置。
import { Markdown, visibleWidth, wrapTextWithAnsi } from '@earendil-works/pi-tui';
import { stepSummaryParts } from '@yuan/shared';
import type { AgentStep, ChatDelta, ChatDone } from '@yuan/shared';
import { choices, streamingChoices } from '@yuan/shared/choices';
import { cut, hang, oneLine, pad } from './text.ts';
import { GLYPH, type Theme } from './theme.ts';

/** head：它是下面那段的抬头，中间不空行。 */
type Entry = { tight: boolean; head?: true; draw(width: number): string[]; cache?: { width: number; lines: string[] } };
type Reply = Entry & { turn: string; text: string; live: boolean };
type Steps = Entry & { turn: string; steps: AgentStep[]; live: boolean };

/** 在做的步骤最多摊开这么多行，更早的并成一行。 */
const STEPS_SHOWN = 6;
const bare = (text: string) => text.replace(/\s+/g, '');

export class Transcript {
  private readonly theme: Theme;
  private entries: Entry[] = [];
  private reply: Reply | null = null;
  private steps: Steps | null = null;
  private replies: Reply[] = [];
  /** 回复正往外冒字时来的那些行，等它说完再摆，不把一句话劈成两半。 */
  private held: Entry[] = [];
  constructor(theme: Theme) { this.theme = theme; }

  get empty(): boolean { return this.entries.length === 0; }
  get streaming(): boolean { return this.reply !== null; }
  /** 换了底色：全部重画。 */
  repaint(): void { for (const e of this.entries) delete e.cache; }

  /** to：这句是回答哪张卡、补给哪件任务的。 */
  owner(text: string, to?: string): void {
    this.entries.push({ tight: false, draw: width => {
      const lines = hang(GLYPH.prompt, text, width);
      const head = to === undefined ? [] : [cut(`  ${this.theme.tone('dim', oneLine(to))}`, width)];
      return [...head, ...lines].map(line => this.theme.owner(pad(line, width)));
    } });
  }
  /** 从这里起是和谁说话。 */
  divider(name: string): void {
    this.entries.push({ tight: false, draw: width => {
      const label = cut(this.theme.tone('brand', oneLine(name), { bold: true }), Math.max(0, width - 6));
      return [cut(`${this.theme.tone('line', '──')} ${label} ${this.theme.tone('line', '─'.repeat(Math.max(0, width - 4 - visibleWidth(label))))}`, width)];
    } });
  }
  /** 下面那几句是哪一天的。 */
  day(word: string): void { this.entries.push({ tight: false, head: true, draw: width => [cut(`  ${this.theme.tone('dim', word)}`, width)] }); }
  /** 以前说过的一句回复。 */
  said(text: string): void { this.startReply(''); if (this.reply) this.reply.text = text; this.leave(); }
  /** 换去别的对话：说到一半的到此为止，后面的字不再接到这里。 */
  leave(): void { this.endReply(); this.endSteps(); this.replies = []; }
  /** 一件事一段：记号加字，长了折行对齐。 */
  note(mark: string, text: string): void { this.rows(width => hang(mark, text, width)); }
  rows(draw: (width: number) => string[]): void {
    const entry: Entry = { tight: true, draw };
    if (this.reply) this.held.push(entry); else this.entries.push(entry);
  }

  step(step: AgentStep): void {
    const known = this.entries.find((e): e is Steps => 'steps' in e && (e as Steps).steps.some(s => s.id === step.id));
    if (known) { known.steps = known.steps.map(s => s.id === step.id ? step : s); delete known.cache; return; }
    this.endReply();
    if (this.steps?.turn !== step.turn_id || this.entries.at(-1) !== this.steps) {
      this.endSteps();
      const made: Steps = { tight: true, turn: step.turn_id, steps: [], live: true, draw: width => this.drawSteps(made, width) };
      this.steps = made; this.entries.push(made);
    }
    this.steps.steps.push(step); delete this.steps.cache;
  }
  delta(d: ChatDelta): void {
    // 从头再来：上一家说到一半倒下了，换了一家重说。
    if (d.offset === 0) this.dropTurn(d.turn_id);
    if (this.reply?.turn !== d.turn_id || d.before !== undefined) { this.endReply(); this.endSteps(); this.startReply(d.turn_id); }
    if (this.reply) { this.reply.text += d.text; delete this.reply.cache; }
  }
  done(d: ChatDone): void {
    this.endSteps();
    const said = this.replies.filter(r => r.turn === d.turn_id);
    if (d.ok && d.event_id !== null && d.text !== '' && bare(said.map(r => r.text).join('')) !== bare(d.text)) {
      this.dropTurn(d.turn_id); this.startReply(d.turn_id);
      if (this.reply) this.reply.text = d.text;
    }
    this.endReply();
    this.replies = [];
    if (!d.ok) for (const [i, line] of [d.text, d.hint, d.command].entries()) if (line) this.note(i === 0 ? this.theme.tone('bad', GLYPH.failed) : ' ', i === 0 ? this.theme.tone('bad', line) : line);
  }

  render(width: number): string[] {
    const out: string[] = [];
    for (const [i, entry] of this.entries.entries()) {
      if (entry.cache?.width !== width) entry.cache = { width, lines: entry.draw(width) };
      const above = this.entries[i - 1];
      if (above && !above.head && !(entry.tight && above.tight)) out.push('');
      for (const line of entry.cache.lines) out.push(line);
    }
    return out;
  }

  private startReply(turn: string): void {
    const made: Reply = { tight: false, turn, text: '', live: true, draw: width => this.drawReply(made, width) };
    this.reply = made; this.replies.push(made); this.entries.push(made);
  }
  private endReply(): void {
    if (this.reply) { this.reply.live = false; delete this.reply.cache; }
    this.reply = null;
    this.entries.push(...this.held.splice(0));
  }
  private endSteps(): void {
    if (this.steps) { this.steps.live = false; delete this.steps.cache; }
    this.steps = null;
  }
  private dropTurn(turn: string): void {
    this.entries = this.entries.filter(e => !this.replies.includes(e as Reply) || (e as Reply).turn !== turn);
    this.replies = this.replies.filter(r => r.turn !== turn);
    if (this.reply?.turn === turn) this.reply = null;
  }

  private drawReply(r: Reply, width: number): string[] {
    const { text, options } = r.live ? { text: streamingChoices(r.text), options: [] } : choices(r.text);
    const mark = this.theme.tone('brand', GLYPH.said);
    const lines = new Markdown(text.trim(), 0, 0, this.theme.markdown).render(Math.max(1, width - 2)).map((line, i) => cut(`${i === 0 ? mark : ' '} ${line}`, width));
    return [...(lines.length ? lines : [mark]), ...options.flatMap(o => hang(' ', this.theme.tone('brand', `${GLYPH.pending} ${o}`), width))];
  }
  private stepLine(s: AgentStep, width: number): string {
    const failed = s.status === 'failed';
    return cut(`${failed ? this.theme.tone('bad', GLYPH.failed) : this.theme.tone(s.status === 'running' ? 'brand' : 'dim', GLYPH.step)} ${this.theme.tone('dim', oneLine(`${s.verb} ${s.title}`))}`, width);
  }
  private summary(steps: AgentStep[]): string {
    return stepSummaryParts(steps).map(p => this.theme.tone(p.tone === 'bad' ? 'bad' : 'dim', p.text)).join('');
  }
  private drawSteps(e: Steps, width: number): string[] {
    const mark = this.theme.tone('dim', GLYPH.step);
    if (e.live) {
      const earlier = e.steps.slice(0, -STEPS_SHOWN);
      return [...(earlier.length ? [cut(`${mark} ${this.summary(earlier)}`, width)] : []), ...e.steps.slice(-STEPS_SHOWN).map(s => this.stepLine(s, width))];
    }
    const [only] = e.steps;
    if (only && e.steps.length === 1) return [this.stepLine(only, width)];
    const lines = wrapTextWithAnsi(this.summary(e.steps), Math.max(1, width - 2));
    return lines.slice(0, 2).map((line, i) => cut(`${i === 0 ? mark : ' '} ${line}${i === 1 && lines.length > 2 ? GLYPH.more : ''}`, width));
  }
}
