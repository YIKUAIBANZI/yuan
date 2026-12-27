// Claude Code 的会话：~/.claude/projects/<目录>/<会话>.jsonl，不进 subagents/。只取他打的字，每条带上 AI 上一段话的结尾和会话标题。
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { clip, dirents, eachLine, inside, MSG_MAX, obj, str, tail, type Material, type Scan } from '../material.ts';

const root = (home: string) => join(home, '.claude', 'projects');
// 项目目录名是工作目录把非字母数字换成「-」；元自己的工人在数据目录下干活，按目录名先丢掉，不用打开文件。
export const encode = (path: string) => path.replace(/[^A-Za-z0-9]/g, '-');

function sessionFiles(home: string, dataDir: string, since: Date): { all: number; recent: { path: string; born: number }[] } {
  const own = encode(dataDir); let all = 0; const recent: { path: string; born: number }[] = [];
  for (const project of dirents(root(home))) {
    if (!project.isDirectory() || project.name.startsWith(own)) continue;
    for (const f of dirents(join(root(home), project.name))) {
      if (!f.isFile() || !f.name.endsWith('.jsonl')) continue;
      all++;
      const path = join(root(home), project.name, f.name); const s = statSync(path);
      if (s.mtimeMs >= since.getTime()) recent.push({ path, born: s.birthtimeMs });
    }
  }
  return { all, recent };
}

/** 只看目录和文件时间，不打开文件：主人点「开始」之前 core 不读他的会话。 */
export function scan(home: string, since: Date, dataDir: string): Scan {
  const { all, recent } = sessionFiles(home, dataDir, since);
  const born = Math.min(...recent.map((r) => r.born));
  return { files: all, sessions: recent.length, from: recent.length ? new Date(Math.max(born, since.getTime())).toISOString() : null };
}

// 他打的字：string，或 text 块的数组；带 tool_result 的是工具结果。
function ownerText(content: unknown): string | undefined {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return undefined;
  const blocks = content.map(obj);
  if (blocks.some((b) => b?.type === 'tool_result')) return undefined;
  const text = blocks.filter((b) => b?.type === 'text').map((b) => str(b?.text) ?? '').join('\n');
  return text || undefined;
}

export async function read(home: string, since: Date, dataDir: string): Promise<{ files: number; materials: Material[] }> {
  const { recent } = sessionFiles(home, dataDir, since);
  const out: Material[] = [];
  for (const { path } of recent) {
    const found: Material[] = [];
    let title: string | undefined; let custom: string | undefined; let ai = ''; let aiId: string | undefined;
    let mine = true;
    await eachLine(path, (row) => {
      if (row.type === 'custom-title') { custom = str(row.customTitle) ?? custom; return; }
      if (row.type === 'ai-title') { title = str(row.aiTitle) ?? title; return; }
      const message = obj(row.message);
      if (row.type === 'assistant' && !row.isSidechain && message) {
        // 一段回复拆成好几条记录，同一个 message.id；只要说的字，不要思考和工具调用。
        const text = Array.isArray(message.content) ? message.content.map(obj).filter((b) => b?.type === 'text').map((b) => str(b?.text) ?? '').join('') : '';
        if (!text) return;
        const id = str(message.id);
        ai = id !== undefined && id === aiId ? ai + text : text; aiId = id;
        return;
      }
      if (row.type !== 'user' || !message) return;
      const entry = str(row.entrypoint); const cwd = str(row.cwd);
      if (entry?.startsWith('sdk-') || (cwd !== undefined && inside(cwd, dataDir))) { mine = false; return; }
      if (row.isMeta || row.isSidechain || row.isCompactSummary || row.toolUseResult !== undefined || obj(row.origin)?.kind === 'task-notification') return;
      const text = ownerText(message.content)?.trim(); const at = str(row.timestamp);
      if (!text || text.startsWith('<') || at === undefined || Date.parse(at) < since.getTime()) return;
      found.push({ id: '', source: 'claude', owner: true, at, where: cwd ?? '', text: clip(text, MSG_MAX), ...(ai && { before: tail(ai) }) });
      ai = ''; aiId = undefined;
    });
    if (!mine) continue;
    const name = custom ?? title;
    out.push(...found.map((m) => name ? { ...m, title: clip(name, 80) } : m));
  }
  return { files: recent.length, materials: out };
}
