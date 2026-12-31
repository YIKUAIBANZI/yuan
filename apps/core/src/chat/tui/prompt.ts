// 输入框：库里的多行编辑器，加上行首的 ❯、上沿写着「这句话是给谁的」，和 / 与 @ 的补全。
import { Editor, visibleWidth, type AutocompleteItem, type AutocompleteProvider, type AutocompleteSuggestions, type TUI } from '@earendil-works/pi-tui';
import { detectTrigger, findModel, findParticipant, parseCommandInput, rankMatches } from '@yuan/shared';
import type { CommandItem, CommandsResponse, ConversationView } from '@yuan/shared';
import { cut, oneLine } from './text.ts';
import { GLYPH, type Theme } from './theme.ts';

export class Prompt extends Editor {
  /** 写着这句话发给谁：不在元这里时是对话的名字，另有去向时是派给谁、回答哪张卡、补给哪件任务。 */
  target: string | null = null;
  private readonly look: Theme;
  constructor(tui: TUI, theme: Theme) {
    super(tui, theme.editor, { paddingX: 2, autocompleteMaxVisible: 8 });
    this.look = theme;
  }
  protected override renderTopBorder(width: number, hiddenLineCount: number): string {
    if (this.target === null || hiddenLineCount > 0 || width < 12) return super.renderTopBorder(width, hiddenLineCount);
    const label = cut(this.look.tone('brand', oneLine(this.target), { bold: true }), width - 6);
    return `${this.look.tone('brand', '──')} ${label} ${this.look.tone('brand', '─'.repeat(Math.max(0, width - 4 - visibleWidth(label))))}`;
  }
  protected override renderBottomBorder(width: number, hiddenLineCount: number): string {
    return this.target === null || hiddenLineCount > 0 ? super.renderBottomBorder(width, hiddenLineCount) : this.look.tone('brand', '─'.repeat(width));
  }
  override render(width: number): string[] {
    const lines = super.render(width);
    if (lines[1]?.startsWith('  ')) lines[1] = `${this.look.tone('brand', GLYPH.prompt, { bold: true })} ${lines[1].slice(2)}`;
    return lines;
  }
}

const EMPTY: CommandsResponse = { commands: [], participants: [] };
/** 当前对话里能用的命令和能派活的人，清单是 core 给的；own 是终端自己的几条。 */
export class Catalog {
  now = EMPTY;
  private readonly load: () => Promise<CommandsResponse>;
  private readonly here: () => ConversationView | undefined;
  private readonly name: (worker: string) => string;
  private readonly own: CommandItem[];
  constructor(load: () => Promise<CommandsResponse>, here: () => ConversationView | undefined, name: (worker: string) => string, own: CommandItem[]) { this.load = load; this.here = here; this.name = name; this.own = own; }
  async refresh(): Promise<void> {
    const at = this.here()?.id;
    const got = await this.load(); const here = this.here();
    // 等的时候换了对话：这份是上一条的。
    if (here?.id !== at) return;
    // 直连对话里是本机那个 agent 在答，@ 对它只是字；bot 能派工人，不能给别的 bot 交活。
    const participants = here?.agent ? [] : here?.bot ? got.participants.filter(p => p.kind === 'worker') : got.participants;
    this.now = { commands: [...this.own, ...got.commands], participants };
  }
  /** 这句话派给谁：名字，工人点了型号档位就一起写上。没有派活是 null。 */
  sendsTo(text: string): string | null {
    const names = parseCommandInput(text, this.now).directives.flatMap(d => {
      if (d.kind !== 'mention') return [];
      const who = findParticipant(this.now, d.target);
      return [[this.name(d.target), d.model && ((who && findModel(who, d.model)?.label) ?? d.model), d.effort].filter(Boolean).join(' · ')];
    });
    return names.length ? names.join('、') : null;
  }
}

/** 整句只有一个 @ 和几个字：这时列的是对话，由 switcher 画。 */
export const switching = (text: string): string | null => /^@(\S*)$/.exec(text)?.[1] ?? null;

/** / 和句中 @ 的补全，语法和看板共用（detectTrigger）。打头一个 / 或 @ 时重新取一次清单。 */
export class Completion implements AutocompleteProvider {
  triggerCharacters = ['@'];
  private readonly catalog: Catalog;
  constructor(catalog: Catalog) { this.catalog = catalog; }

  async getSuggestions(lines: string[], row: number, col: number): Promise<AutocompleteSuggestions | null> {
    if (switching(lines.join('\n')) !== null) return null;
    const before = [...lines.slice(0, row), (lines[row] ?? '').slice(0, col)].join('\n');
    if (/(^|\s)[/@]$/.test(before)) await this.catalog.refresh();
    const trigger = detectTrigger(before, before.length, this.catalog.now);
    if (!trigger) return null;
    const items = this.items(trigger, this.catalog.now);
    return items.length ? { items, prefix: before.slice(trigger.start) } : null;
  }
  applyCompletion(lines: string[], row: number, col: number, item: AutocompleteItem, prefix: string): { lines: string[]; cursorLine: number; cursorCol: number } {
    const line = lines[row] ?? ''; const start = line.slice(0, col - prefix.length);
    const put = `${/^[/@]/.exec(prefix)?.[0] ?? ''}${item.value} `;
    return { lines: lines.map((l, i) => i === row ? start + put + line.slice(col) : l), cursorLine: row, cursorCol: start.length + put.length };
  }

  private items(t: NonNullable<ReturnType<typeof detectTrigger>>, catalog: CommandsResponse): AutocompleteItem[] {
    const item = (value: string, label: string, description?: string): AutocompleteItem => ({ value, label, ...(description && { description: oneLine(description) }) });
    if (t.kind === 'command') {
      return rankMatches(t.inline ? catalog.commands.filter(c => c.kind === 'skill') : catalog.commands, t.query, c => ({ primary: c.name, aliases: [c.label, c.description] })).map(c => item(c.name, `/${c.name}`, c.description));
    }
    if (t.kind === 'command_arg') {
      const options = catalog.commands.find(c => c.name.toLowerCase() === t.command.toLowerCase())?.options ?? [];
      return rankMatches(options, t.query, o => ({ primary: o.value, ...(o.label && { aliases: [o.label] }) })).map(o => item(o.value, o.value, o.label));
    }
    if (t.kind === 'participant') return rankMatches(catalog.participants, t.query, p => ({ primary: p.id, aliases: [p.label, p.description] })).map(p => item(p.id, `@${p.id}`, p.description));
    const who = findParticipant(catalog, t.target);
    if (!who) return [];
    if (t.kind === 'model') return rankMatches(who.models, t.query, m => ({ primary: m.id, aliases: [m.label] })).map(m => item(m.id, m.id, m.label === m.id ? undefined : m.label));
    return rankMatches(findModel(who, t.model)?.efforts ?? [], t.query, e => ({ primary: e })).map(e => item(e, e));
  }
}
