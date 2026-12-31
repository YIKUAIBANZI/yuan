// 工具结果太长时给模型的那份：掐头留尾，全文落在 workspace/results，要用再去读。账本里存的仍是全文。
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { YuanTool } from './types.ts';

const LIMIT = 8_000;
const READ_LIMIT = 20_000;
const KEEP_DAYS = 7;
// 技能和记忆要整份照着做；浏览器在 mcp.ts 里按页面变化缩过了；电脑操控的界面树掐了中间就找不到要点的编号；
// 读网页自己一次给 2 万字，再掐短只会多翻几次，总量更大（实测多近一倍）。
const WHOLE = /^(skill|read_memory|recall|web_fetch|mcp__(browser|chrome|computer)__.*)$/;

export const resultsDir = (dataDir: string) => join(dataDir, 'workspace', 'results');

/** 存全文，回绝对路径。序号接着目录里这一轮已有的往下编，core 重启后也不盖掉前面的。 */
export function saveResult(dataDir: string, owner: string, tool: string, text: string): string {
  const dir = resultsDir(dataDir);
  mkdirSync(dir, { recursive: true });
  const safe = (s: string) => s.replace(/[^\w-]/g, '_').slice(0, 80);
  const prefix = `${safe(owner)}-`;
  const last = Math.max(0, ...readdirSync(dir).filter((f) => f.startsWith(prefix)).map((f) => parseInt(f.slice(prefix.length), 10) || 0));
  const path = join(dir, `${prefix}${last + 1}-${safe(tool)}.txt`);
  writeFileSync(path, text);
  return path;
}

/** 过了保留期的全文，按文件修改时间清；回清了几个。 */
export function pruneResults(dataDir: string, now: Date): number {
  const dir = resultsDir(dataDir);
  if (!existsSync(dir)) return 0;
  const old = readdirSync(dir).map((f) => join(dir, f)).filter((p) => statSync(p).mtimeMs < now.getTime() - KEEP_DAYS * 86_400_000);
  for (const path of old) rmSync(path);
  return old.length;
}

// 切在一个表情中间会留下半个字符，有的模型接口直接退回整个请求。
const first = (s: string, n: number) => s.slice(0, n).replace(/[\ud800-\udbff]$/, '');
const last = (s: string, n: number) => s.slice(-n).replace(/^[\udc00-\udfff]/, '');
/** 按整行截到 n 字以内；头一行就超了的从行中间断。 */
export const headLines = (s: string, n: number): string => {
  if (s.length <= n) return s;
  const end = s.lastIndexOf('\n', n);
  return end > 0 ? s.slice(0, end) : first(s, n);
};

function middle(body: string, whole: string, tool: string, save: (text: string) => string): string {
  const [head, tail] = tool === 'bash' ? [2_000, 6_000] : [5_500, 2_500];
  return `${first(body, head)}\n…（中间省了 ${body.length - head - tail} 字；全文 ${whole.length} 字存在 ${save(whole)}，找某几行先用 bash grep，要通读再 read_file）…\n${last(body, tail)}`;
}

function clip(text: string, tool: string, save: (text: string) => string): string {
  if (text.length <= LIMIT) return text;
  const [, before = '', body = '', after = ''] = /^([\s\S]*?<yuan_data kind="[^"]*">\n)([\s\S]*)(\n<\/yuan_data>[\s\S]*)$/.exec(text) ?? [];
  // 包外面还有一大段的不是「一份数据」，是命令输出里碰巧带着标签，整段截。
  if (!before || text.length - body.length > 2_000) return middle(text, text, tool, save);
  if (body.length <= LIMIT) return text;
  // 几块挨着的合成一块：中间的标签可能只剩半对。
  return before + middle(body, text, tool, save).replace(/<\/?yuan_data[^>]*>/g, '') + after;
}

// 读文件不另存：原文件就在那，说清从哪行接着读。
function clipRead(text: string, { path, offset = 1 }: { path: string; offset?: number }): string {
  if (text.length <= READ_LIMIT) return text;
  const hint = /\n\n(\[[^\n]*Use offset=\d+ to continue\.\])$/.exec(text);
  const body = hint ? text.slice(0, hint.index) : text;
  const start = Math.max(1, offset);
  const kept = headLines(body, READ_LIMIT);
  const lines = kept.split('\n').length;
  // 截断的是一份存下来的数据，把包补齐，后面的提示才在包外面。
  const close = kept.startsWith('<yuan_data ') && !kept.includes('</yuan_data>') ? '\n</yuan_data>' : '';
  const next = body.length > kept.length && body[kept.length] !== '\n'
    ? `第 ${start} 行太长，这次只给前 ${kept.length} 字，后面的用 bash 取：sed -n '${start}p' '${path}' | cut -c${kept.length + 1}-${kept.length + READ_LIMIT}`
    : `这次给到第 ${start + lines - 1} 行，接着读 offset=${start + lines}`;
  return `${kept}${close}\n\n${hint ? `${hint[1]}\n` : ''}[${next}]`;
}

/** 包在记账那层外面：账本里是全文，模型拿到的是短的。 */
export function clipTools(tools: YuanTool[], { dataDir, turnId }: { dataDir: string; turnId: string }): YuanTool[] {
  return tools.map((tool) => {
    if (WHOLE.test(tool.name)) return tool;
    const short = (text: string, args: unknown) => tool.name === 'read_file' ? clipRead(text, args as { path: string; offset?: number })
      : clip(text, tool.name, (whole) => saveResult(dataDir, turnId, tool.name, whole));
    return { ...tool, execute: async (id, args, ...rest) => {
      // 命令没跑成时整段输出是从报错里来的，一样会很长。
      const out = await tool.execute(id, args, ...rest).catch((e: unknown) => {
        if (e instanceof Error) e.message = short(e.message, args);
        throw e;
      });
      return { ...out, content: out.content.map((c) => c.type === 'text' ? { ...c, text: short(c.text, args) } : c) };
    } };
  });
}
