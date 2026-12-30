import type { ChatSysLine, SummaryPart } from '@yuan/shared';

export function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  // 先取整再看进不进位，不然差一点到 1 MB 的会写成 1024 KB。
  const kb = Math.round(bytes / 1024);
  if (kb < 1024) return `${kb} KB`;
  const mb = (bytes / 1024 ** 2).toFixed(1);
  if (Number(mb) < 1024) return `${mb} MB`;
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

/** 视频多长：0:08、12:30、1:02:30。 */
export function clock(seconds: number): string {
  const s = Math.round(seconds);
  const two = (n: number) => String(n).padStart(2, '0');
  return s < 3600 ? `${Math.floor(s / 60)}:${two(s % 60)}` : `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}`;
}

const TEXT_EXT = ['md', 'txt', 'pdf', 'doc', 'docx'];
const IMAGE_EXT = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'];
const VIDEO_EXT = ['mp4', 'm4v', 'mov', 'webm'];
export function fileIcon(name: string): 'file' | 'image' | 'video' | 'blank' {
  const ext = name.includes('.') ? name.split('.').pop()?.toLowerCase() ?? '' : '';
  if (TEXT_EXT.includes(ext)) return 'file';
  if (IMAGE_EXT.includes(ext)) return 'image';
  if (VIDEO_EXT.includes(ext)) return 'video';
  return 'blank';
}
const PLAIN_EXT = ['md', 'markdown', 'txt', 'json', 'csv', 'log', 'yaml', 'yml', 'ts', 'tsx', 'js', 'py', 'css', 'xml', 'sh'];
const WEB_EXT = ['html', 'htm'];
/** 右栏预览认哪几种：图片和视频直接显示，PDF 自己画，文本读 raw，网页放进沙盒里跑，其余看不了。 */
export function previewKind(name: string): 'image' | 'text' | 'web' | 'pdf' | 'video' | 'none' {
  const ext = name.includes('.') ? name.split('.').pop()?.toLowerCase() ?? '' : '';
  if (ext === 'pdf') return 'pdf';
  if (VIDEO_EXT.includes(ext)) return 'video';
  return IMAGE_EXT.includes(ext) ? 'image' : PLAIN_EXT.includes(ext) ? 'text' : WEB_EXT.includes(ext) ? 'web' : 'none';
}

export const summaryText = (parts: readonly SummaryPart[]): string => parts.map(p => p.text).join('');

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
