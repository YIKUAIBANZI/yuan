import type { ChannelView, ChatSysLine, SummaryPart } from '@yuan/shared';

export function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${Math.round(bytes / 1024)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

/** 任务页「用时」：14 分、1 小时 5 分、40 秒。数字和汉字之间一个半角空格。 */
export function elapsedWords(ms: number): string {
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec} 秒`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m ? `${h} 小时 ${m} 分` : `${h} 小时`;
}

const TEXT_EXT = ['md', 'txt', 'pdf', 'doc', 'docx'];
const IMAGE_EXT = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'];
export function fileIcon(name: string): 'file' | 'image' | 'blank' {
  const ext = name.includes('.') ? name.split('.').pop()?.toLowerCase() ?? '' : '';
  if (TEXT_EXT.includes(ext)) return 'file';
  if (IMAGE_EXT.includes(ext)) return 'image';
  return 'blank';
}
const PLAIN_EXT = ['md', 'markdown', 'txt', 'json', 'csv', 'log', 'yaml', 'yml', 'ts', 'tsx', 'js', 'py', 'css', 'xml', 'sh'];
const WEB_EXT = ['html', 'htm'];
/** 右栏预览认哪几种：图片直接显示，文本读 raw，网页读 raw 放进沙盒里跑，其余看不了（raw 对二进制也回 text/plain，不能靠它判断）。 */
export function previewKind(name: string): 'image' | 'text' | 'web' | 'none' {
  const ext = name.includes('.') ? name.split('.').pop()?.toLowerCase() ?? '' : '';
  return IMAGE_EXT.includes(ext) ? 'image' : PLAIN_EXT.includes(ext) ? 'text' : WEB_EXT.includes(ext) ? 'web' : 'none';
}

export const summaryText = (parts: readonly SummaryPart[]): string => parts.map(p => p.text).join('');

const ASK: Record<'approval' | 'question' | 'alert' | 'wait', string> = { approval: '待批准', question: '待回答', alert: '待确认', wait: '待回复' };

/** 浮窗「需要你」那句；没有事返回 null。一件说具体的，两件以上说件数；件数给了就用给的（右栏「等你」那个数）。 */
export function needsYou(
  inbox: readonly { kind: 'approval' | 'question' | 'alert' | 'wait'; status: 'open' | 'resolved'; ref_id?: string | null }[],
  channels: readonly Pick<ChannelView, 'id' | 'label' | 'state'>[],
  count?: number,
): string | null {
  // 渠道掉线 core 也记一条 alert（ref_id channel:…），下面按渠道说更具体，这里不重复算。
  const lines = inbox.filter(i => i.status === 'open' && !i.ref_id?.startsWith('channel:')).map(i => ASK[i.kind]);
  for (const c of channels) {
    if (c.state === 'needs_scan') lines.push(`${c.label}待扫码`);
    else if (c.state === 'needs_binding') lines.push(`${c.label}待绑定`);
    else if (c.state === 'disconnected') lines.push(`${c.label}连接已断开`);
  }
  const total = count ?? lines.length;
  return total > 1 ? `${total} 件事待处理` : lines[0] ?? (total === 1 ? '1 件事待处理' : null);
}

/** 灰字放哪：有 turn_id 的贴在那一轮回复前；没有的按时间插到第一条更晚的消息前；比所有消息都晚的放末尾。 */
export function placeSys(
  messages: readonly { event_id: string; turn_id?: string | null; occurred_at?: string }[],
  sys: readonly ChatSysLine[],
): { before: Map<string, ChatSysLine[]>; tail: ChatSysLine[] } {
  const before = new Map<string, ChatSysLine[]>();
  const tail: ChatSysLine[] = [];
  const put = (id: string, line: ChatSysLine) => before.set(id, [...(before.get(id) ?? []), line]);
  for (const line of sys) {
    const byTurn = line.turn_id ? messages.find(m => m.turn_id === line.turn_id) : undefined;
    // 消息的时间带时区，灰字是 UTC：按字面比会差出整个时区。
    const at = Date.parse(line.created_at);
    const target = byTurn ?? messages.find(m => Date.parse(m.occurred_at ?? '') > at);
    if (target) put(target.event_id, line);
    else tail.push(line);
  }
  return { before, tail };
}

/**
 * 忘掉预览里的样例是 core 原样给的那一行：流水是一行 JSON，记忆是一行带标注的列表项。
 * 这里只挑出人说的那句话来显示；认不出就原样给。
 */
export function forgetSample(kind: string, summary: string): string {
  if (kind === 'archive_lines') {
    const quoted = /"text":"((?:[^"\\]|\\.)*)/.exec(summary)?.[1];
    if (quoted === undefined) return summary;
    try { return JSON.parse(`"${quoted}"`) as string; } catch { return quoted; }
  }
  if (kind === 'memory_items') return summary.replace(/^\s*-\s+(?:\[[^\]]+\]\s+)?/, '').replace(/\s*<!--[\s\S]*$/, '');
  return summary;
}

/** 一份 Markdown 的开头几句，当卡上的摘要：标题、注释、列表和强调的记号都不要，链接只留字（截断在网址中间的也算）。 */
export function excerpt(md: string): string {
  return md.replace(/<!--[\s\S]*?-->/g, '').split('\n').filter(line => !/^\s*(#|---|```)/.test(line))
    .map(line => line.replace(/^\s*(?:[-*>]|\d+\.)\s+/, '').replace(/!?\[([^\]]*)\]\([^)\s]*\)?/g, '$1').replace(/\*\*|`/g, '').trim()).filter(Boolean)
    .join('\n').replace(/([。！？；：，])\n/g, '$1').replace(/\n/g, ' · ').slice(0, 160);
}
