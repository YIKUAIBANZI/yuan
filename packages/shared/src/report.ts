/** 工人交活的那段话，拆成看板和汇报都用得上的样子：lead 是一句结论，body 是其余的 Markdown，notes 是 `> [!…]` 里要主人知道的话。 */
export type WorkerReport = { lead: string; body: string; notes: string[] };

// 旧模板的四段小标题：账本里还有很多，照样要排得好看。
const HEADS = ['做了什么', '没做什么', '怎么验的', '要主人知道的'] as const;
const HEAD = new RegExp(`^[\\s#*>\\-]*(?:\\d+[.)、]\\s*)?[*\\s]*(${HEADS.join('|')})[*\\s]*[：:]?[*\\s]*(.*)$`);
// 给 core 看的几行标记，不是说给主人的。
const MARKER = /^YUAN_(?:DELIVERABLES|NOTES|QUESTION|ACCESS|CHOICE):/;
const ALERT = /^\s*>\s*\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*/i;
const NOTHING = /^(?:无|没有|略|暂无)[。.]?$/;
const LEAD_MAX = 80;

/** 头一句：到第一个句末标点或换行为止。小数点、文件名里的点不算句末。 */
export function firstSentence(text: string): { head: string; rest: string } {
  const body = text.trim();
  const end = /[。！？!?](?=[^。！？!?]|$)|\.(?=\s|$)|\n/.exec(body);
  if (!end) return { head: body, rest: '' };
  const at = end.index + (end[0] === '\n' ? 0 : 1);
  return { head: body.slice(0, at).replace(/[。.]$/, ''), rest: body.slice(at).trim() };
}

function legacy(lines: string[]): string | null {
  const parts = new Map<string, string[]>(); let cur: string[] | undefined;
  for (const line of lines) {
    const m = HEAD.exec(line);
    if (m) { cur = [m[2] ?? '']; parts.set(m[1] ?? '', cur); } else cur?.push(line);
  }
  if (parts.size < 2) return null;
  const of = (head: typeof HEADS[number]) => { const t = (parts.get(head) ?? []).join('\n').trim(); return NOTHING.test(t) ? '' : t; };
  const did = firstSentence(of('做了什么'));
  const note = of('要主人知道的');
  return [did.head, did.rest, of('怎么验的') && `**验证** ${of('怎么验的')}`, of('没做什么') && `**没做** ${of('没做什么')}`, note && `> [!NOTE]\n${note.split('\n').map(l => `> ${l}`).join('\n')}`]
    .filter(Boolean).join('\n\n');
}

export function parseReport(message: string): WorkerReport {
  const lines = message.replaceAll('\r\n', '\n').split('\n').filter(l => !MARKER.test(l));
  const text = (legacy(lines) ?? lines.join('\n')).trim();
  const [first = ''] = text.split('\n', 1);
  // 头一段是清单、表格、引用、代码的没有结论句，整段照排。
  const plain = first !== '' && !/^\s*(?:[-*+>|]|\d+[.)]\s|```|~~~)/.test(first.replace(/^\*\*/, ''));
  let lead = ''; let body = text;
  if (plain) {
    const heading = /^#{1,6}\s+/.exec(first);
    const line = first.slice(heading?.[0].length ?? 0).trim();
    const cut = heading || line.length <= LEAD_MAX ? { head: line.replace(/。$/, ''), rest: '' } : firstSentence(line);
    lead = cut.head.replace(/^\*\*([^*]+)\*\*$/, '$1');
    body = [cut.rest, text.slice(first.length)].filter(Boolean).join('').trim();
  }
  // 要他动手的写在哪儿都提到结论底下：他多半只看到这里。
  const act: string[] = []; const know: string[] = []; const rest: string[] = []; const top: string[] = [];
  let notes: string[] | null = null;
  for (const line of body.split('\n')) {
    const alert = ALERT.exec(line);
    if (alert) { notes = /IMPORTANT/i.test(alert[0]) ? act : know; notes.push(line.replace(ALERT, '')); if (notes === act && top.length > 0) top.push(''); }
    else if (notes && /^\s*>/.test(line)) notes[notes.length - 1] += `\n${line.replace(/^\s*>\s?/, '')}`;
    else notes = null;
    (notes === act ? top : rest).push(line);
  }
  return { lead, body: [top, rest].map(l => l.join('\n').trim()).filter(Boolean).join('\n\n'), notes: [...act, ...know].map(n => n.trim()).filter(Boolean) };
}
