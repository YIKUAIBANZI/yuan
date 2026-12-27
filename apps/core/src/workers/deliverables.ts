import { basename, extname, relative, resolve } from 'node:path';

const DOCS = new Set(['.md', '.markdown', '.txt', '.pdf', '.doc', '.docx', '.rtf', '.pages', '.odt']);
const CODE = new Set(['.ts', '.tsx', '.js', '.jsx', '.py', '.css', '.sh', '.go', '.rs', '.java', '.swift', '.c', '.h', '.cpp', '.sql']);
const SUPPORT = /(?:^|\/)(?:src|source|sources|repo|repos|vendor|node_modules|assets|materials|素材|源码|tmp|temp|intermediate|cache)(?:\/|$)/i;
const REPO_DOC = /^(?:readme|changelog|license|contributing|agents|claude)(?:\.|$)/i;

type File = { path: string; name?: string; rel?: string; rel_path?: string | null };
/** 标记只选择本单已有的产物；无标记时仅把文档作为交付物。 */
export function selectDeliverables<T extends File>(files: readonly T[], marked?: readonly string[], root?: string): T[] {
  const selected = marked === undefined ? null : new Set(marked.map(p => root ? resolve(root, p) : p));
  return files.filter(f => {
    const rel = root ? relative(root, f.path) : f.rel ?? f.rel_path ?? f.name ?? basename(f.path);
    if (SUPPORT.test(rel) || CODE.has(extname(rel).toLowerCase()) || REPO_DOC.test(basename(rel)) || extname(rel).toLowerCase() === '.log') return false;
    return selected ? selected.has(f.path) : DOCS.has(extname(rel).toLowerCase()) && (!rel.includes('/') || /^(?:docs|documents|reports?|deliverables|output|文档|报告|调研|交付物|成品)\//i.test(rel));
  });
}

export function markedDeliverables(message: string): string[] | undefined {
  const line = message.split('\n').findLast(l => l.startsWith('YUAN_DELIVERABLES:'));
  if (!line) return undefined;
  // 工人输出是边界数据；格式不对照未标记处理，不影响交活。
  try {
    const value: unknown = JSON.parse(line.slice('YUAN_DELIVERABLES:'.length));
    return Array.isArray(value) && value.every(p => typeof p === 'string') ? value as string[] : undefined;
  } catch { return undefined; }
}

export const DELIVERY_RULE = '\n交活时最后另起一行 YUAN_DELIVERABLES: ["相对路径"]，只标给主人查看的关键交付物（调研文档、成品），没有就写 []；源码副本、素材、中间文件不要标。未标时只带文档类交付物，其余文件留在对应任务详情。';
