// 打一个 @ 时输入框下面那张表：所有对话（编号就是看板左栏从上往下数）和能派活的工人。选中哪一行由这里记，怎么切由 app 做。
import { convTitle, lastPart, ownWords, rankMatches, shortTime, visibleOrder } from '@yuan/shared';
import type { ConversationView } from '@yuan/shared';
import { workerNameOf } from '../../workers/registry.ts';
import type { Session } from '../session.ts';
import { houseWords } from '../view.ts';
import { switching, type Catalog } from './prompt.ts';
import { around, cut, fit, oneLine, pad, spread } from './text.ts';
import { GLYPH, WORDS, type Theme } from './theme.ts';

/** conv 有值是一条对话，n 是它的编号；mention 有值就能派活，是 @ 后面该写的名字。 */
export type Row = { key: string; conv?: string; n: number; name: string; side: boolean; what: string; when: string; mention: string | null; also: string[] };
export type Listing = { query: string; rows: Row[]; at: number };

const NAME_WIDTH = 16;

export class Switcher {
  private readonly theme: Theme; private readonly catalog: Catalog; private readonly session: () => Session;
  /** 主人挪到的那一行；没挪过就是默认的那行。 */
  private moved: string | null = null;
  constructor(theme: Theme, catalog: Catalog, session: () => Session) { this.theme = theme; this.catalog = catalog; this.session = session; }

  /** 字变了，从默认那行重新选起。 */
  typed(): void { this.moved = null; }
  /** 这句话该不该列、列哪些；一行都没有时是 null，照平常的话处理。 */
  list(text: string, previous: string | null): Listing | null {
    const query = switching(text);
    if (query === null) return null;
    const rows = this.match(query);
    if (!rows.length) return null;
    const at = rows.findIndex(r => r.key === this.moved);
    return { query, rows, at: at >= 0 ? at : this.usual(rows, query, previous) };
  }
  move(l: Listing, step: number): void { this.moved = l.rows[(l.at + step + l.rows.length) % l.rows.length]?.key ?? null; }

  render(l: Listing, width: number, max: number): string[] {
    const lines: string[] = []; let focus = 0;
    for (const [i, row] of l.rows.entries()) {
      if (row.conv === undefined && l.rows[i - 1]?.conv !== undefined) lines.push('');
      if (row.conv === undefined && (i === 0 || l.rows[i - 1]?.conv !== undefined)) lines.push(cut(this.theme.tone('dim', `  ${WORDS.workers}`), width));
      if (i === l.at) focus = lines.length;
      lines.push(this.draw(row, i === l.at, width));
    }
    const hint = this.hint(l, width);
    return max < 4 || !hint ? around(lines, focus, max) : [...around(lines, focus, max - 2), '', hint];
  }

  private rows(): { convs: Row[]; workers: Row[] } {
    const s = this.session(); const { participants } = this.catalog.now;
    const byId = new Map(s.convs.map(c => [c.id, c]));
    const convs = visibleOrder(s.convs, () => false).flatMap(id => byId.get(id) ?? []).map((c, i): Row => ({
      key: `conv:${c.id}`, conv: c.id, n: i + 1, name: convTitle(c), side: c.kind === 'side', what: whatOf(c), when: c.last ? shortTime(c.last.at) : '',
      mention: c.kind === 'bot' ? participants.find(p => p.kind === 'bot' && p.id === c.bot?.name)?.id ?? null : null, also: c.agent ? [c.agent.label, lastPart(c.agent.cwd)] : [],
    }));
    const workers = participants.filter(p => p.kind === 'worker').map((p): Row => {
      const house = s.brain?.brains.find(b => workerNameOf(b.id) === p.id);
      const [name = p.label, ...spec] = (house && s.brain && houseWords(s.brain, house.id)) ?? [];
      return { key: `worker:${p.id}`, n: 0, name, side: false, what: house ? spec.join(' · ') : p.description, when: '', mention: p.id, also: [p.id, p.label, p.description] };
    });
    return { convs, workers };
  }
  /** 编号打头对得上的也算：@1 列出第 1 个和第 10 个，名字以数字开头的一样找得到。 */
  private match(query: string): Row[] {
    const { convs, workers } = this.rows();
    const by = (rows: Row[]) => alike(rows, query);
    if (!/^\d+$/.test(query)) return [...by(convs), ...by(workers)];
    const named = new Set(by(convs));
    return [...convs.filter(r => String(r.n).startsWith(query) || named.has(r)), ...by(workers)];
  }
  /** 只打 @ 时是上一个对话，没有就第一个不是眼前的；打了数就是那个编号；打了字，对话和工人放一起比，最像的那行，一样像先算对话。 */
  private usual(rows: Row[], query: string, previous: string | null): number {
    if (/^\d+$/.test(query)) return Math.max(0, rows.findIndex(r => String(r.n) === query));
    if (query !== '') return Math.max(0, rows.indexOf(alike(rows, query)[0] as Row));
    const back = rows.findIndex(r => r.conv !== undefined && r.conv === previous);
    return back >= 0 ? back : Math.max(0, rows.findIndex(r => r.conv !== this.session().conv));
  }

  private draw(row: Row, on: boolean, width: number): string {
    const { theme } = this;
    const name = pad(cut(`${row.side ? '  ' : ''}${oneLine(row.name)}`, NAME_WIDTH), NAME_WIDTH);
    const lead = `${on ? theme.tone('brand', GLYPH.prompt, { bold: true }) : ' '} ${theme.tone('dim', (row.n ? String(row.n) : '').padEnd(2))}`;
    return spread(`${lead} ${on ? theme.tone('brand', name, { bold: true }) : name} ${theme.tone('dim', oneLine(row.what))}`, theme.tone('dim', row.when), Math.max(1, width - 2));
  }
  /** 只写选中这一行真能按的。 */
  private hint(l: Listing, width: number): string {
    const row = l.rows[l.at] as Row; const here = row.conv === this.session().conv;
    const keys: [string, string][] = [];
    if (row.conv === undefined) keys.push([WORDS.enter, WORDS.dispatch]);
    else {
      if (!here) keys.push([WORDS.enter, WORDS.switchTo]);
      if (row.mention !== null) keys.push(['Tab', WORDS.dispatch]);
      if (!here && l.query === '') keys.push([`@${row.n} ${WORDS.enter}`, `直接到第 ${row.n} 个`]);
    }
    // 中间隔四格，比 fit 按「 · 」算的宽一格。
    const kept = fit(keys.map(([key, what]) => `${key} ${what} `), width - 4).length;
    return keys.slice(0, kept).map(([key, what], i) => `${i === 0 ? '  ' : '    '}${key} ${this.theme.tone('dim', what)}`).join('');
  }
}

const alike = (rows: Row[], query: string) => rankMatches(rows, query, r => ({ primary: r.name, aliases: r.also }));

/** 正在做什么；没在做就是最后一句。直连对话前面写是哪个文件夹。 */
function whatOf(c: ConversationView): string {
  const now = c.doing ?? (c.last && (c.last.mine ? ownWords(c.last.text) : c.last.text)) ?? '';
  return [c.agent && c.kind === 'agent' ? lastPart(c.agent.cwd) : '', now].filter(Boolean).join(' · ');
}
