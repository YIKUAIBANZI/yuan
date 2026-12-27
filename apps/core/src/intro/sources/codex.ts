// Codex 的会话：~/.codex/sessions/年/月/日/rollout-*.jsonl。只取 role=user 的 input_text，带上 AI 上一段话的结尾。
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { clip, dirents, eachLine, inside, MSG_MAX, obj, str, tail, type Material, type Scan } from '../material.ts';

function sessionFiles(home: string, since: Date): { all: number; recent: { path: string; born: number }[] } {
  let all = 0; const recent: { path: string; born: number }[] = [];
  const walk = (dir: string) => {
    for (const e of dirents(dir)) {
      const path = join(dir, e.name);
      if (e.isDirectory()) walk(path);
      else if (e.isFile() && e.name.startsWith('rollout-') && e.name.endsWith('.jsonl')) {
        all++;
        const s = statSync(path);
        if (s.mtimeMs >= since.getTime()) recent.push({ path, born: s.birthtimeMs });
      }
    }
  };
  walk(join(home, '.codex', 'sessions'));
  return { all, recent };
}

/** 只看目录和文件时间，不打开文件。子代理和 codex exec 的要打开才认得出，这里一起数进去。 */
export function scan(home: string, since: Date): Scan {
  const { all, recent } = sessionFiles(home, since);
  const born = Math.min(...recent.map((r) => r.born));
  return { files: all, sessions: recent.length, from: recent.length ? new Date(Math.max(born, since.getTime())).toISOString() : null };
}

// 系统包在他的话外面的：标签开头的环境说明，和每个会话开头那份 AGENTS.md。
const wrapper = (text: string) => text.startsWith('<') || text.startsWith('# AGENTS.md instructions');

export async function read(home: string, since: Date, dataDir: string): Promise<{ files: number; materials: Material[] }> {
  const { recent } = sessionFiles(home, since);
  const out: Material[] = [];
  for (const { path } of recent) {
    const found: Material[] = []; const seen = new Set<string>(); const said = new Set<string>();
    let cwd = ''; let mine = true; let ai = '';
    await eachLine(path, (row) => {
      const p = obj(row.payload);
      if (!p) return;
      if (row.type === 'session_meta') {
        cwd = str(p.cwd) ?? cwd;
        // 子代理（guardian 这些）的 source 是对象；codex exec 是元或脚本在调；yuan 是直连对话，原话已经在元的流水里。
        if (obj(p.source) || p.source === 'exec' || p.originator === 'codex_exec' || p.originator === 'yuan' || (cwd && inside(cwd, dataDir))) mine = false;
        return;
      }
      if (row.type !== 'response_item' || p.type !== 'message' || !Array.isArray(p.content)) return;
      const parts = p.content.map(obj);
      if (p.role === 'assistant') {
        const text = parts.filter((b) => b?.type === 'output_text').map((b) => str(b?.text) ?? '').join('');
        if (text) ai = text;
        return;
      }
      if (p.role !== 'user') return;
      const at = str(row.timestamp);
      const text = parts.filter((b) => b?.type === 'input_text').map((b) => str(b?.text)?.trim() ?? '').filter((t) => t && !wrapper(t)).join('\n');
      if (!text || at === undefined || Date.parse(at) < since.getTime()) return;
      const before = ai ? tail(ai) : undefined;
      // 压缩上下文后 Codex 会把前面他说过的话重放一遍，有时连着上文，有时没有。
      const key = `${before ?? ''}\n${text}`;
      if (seen.has(key) || (!before && said.has(text))) return;
      seen.add(key); said.add(text);
      found.push({ id: '', source: 'codex', owner: true, at, where: cwd, text: clip(text, MSG_MAX), ...(before && { before }) });
      ai = '';
    });
    if (mine) out.push(...found);
  }
  return { files: recent.length, materials: out };
}
