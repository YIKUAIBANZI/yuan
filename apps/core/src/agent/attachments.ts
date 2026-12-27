// 主人发来的文件：存进 workspace/inbox/，账本 inbound_files 记是哪条话带的。
// 元在话里看到的是「[收到文件] 路径」那一行（渠道来的文件早就是这个写法），用读文件工具自己去读；图片另外直接给吃得了图的大脑。
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { z } from 'zod';
import { fileLine, MAX_ATTACH_BYTES, MAX_ATTACH_FILES, MAX_ATTACH_TOTAL_BYTES } from '@yuan/shared';
import type { InboundFile } from '@yuan/shared';
import type { Ledger } from '../ledger/db.ts';
import { newId } from '../ledger/ids.ts';
import { imageSize } from './image-size.ts';

/** 给大脑的一张图：只带路径，哪家要 base64 自己读。 */
export type BrainImage = { path: string; mime: string };

// 四家（Claude、Codex、ACP、pi-ai）都认的那几种；官方 API 单张 base64 上限 10MB，留出余量。
const IMAGE_MIME: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
const IMAGE_MAX_BYTES = 5 * 1024 * 1024;

/** 看板请求体里的一个文件，已经从 base64 解出来。 */
export type Upload = { name: string; bytes: Buffer };

const uploadBody = z.object({
  name: z.string().transform((s) => basename(s)).refine((n) => n !== '' && n !== '.' && n !== '..' && !n.includes('\0')),
  data: z.string().refine((d) => /^[A-Za-z0-9+/]*={0,2}$/.test(d) && d.length % 4 === 0),
});

/** 看板请求体里的 files：发消息和给任务补话同一套校验、同一份上限。 */
export function parseUploads(raw: unknown): { files: Upload[] } | { error: string; status: 400 | 413 } {
  if (raw === undefined) return { files: [] };
  if (!Array.isArray(raw)) return { error: '文件无效', status: 400 };
  if (raw.length > MAX_ATTACH_FILES) return { error: '文件太多', status: 413 };
  const files: Upload[] = [];
  let total = 0;
  for (const one of raw) {
    const file = uploadBody.safeParse(one).data;
    if (!file) return { error: '文件无效', status: 400 };
    const bytes = Buffer.from(file.data, 'base64');
    total += bytes.length;
    if (bytes.length > MAX_ATTACH_BYTES || total > MAX_ATTACH_TOTAL_BYTES) return { error: '文件太大', status: 413 };
    files.push({ name: file.name, bytes });
  }
  return { files };
}

/** 存一个收到的文件进 workspace/inbox/，重名的加 -2、-3；返回绝对路径。 */
export function saveInbox(dataDir: string, name: string, bytes: Uint8Array): string {
  const dir = join(dataDir, 'workspace', 'inbox');
  mkdirSync(dir, { recursive: true });
  let path = join(dir, basename(name));
  for (let n = 2; existsSync(path); n++) path = join(dir, basename(name).replace(/(\.[^.]*)?$/, `-${n}$1`));
  writeFileSync(path, bytes);
  return path;
}

export function recordFiles(ledger: Ledger, inboundId: string, paths: string[], at: string): InboundFile[] {
  const insert = ledger.db.prepare('INSERT INTO inbound_files (id,inbound_id,path,name,size,created_at) VALUES (?,?,?,?,?,?)');
  return paths.map((path) => {
    const file: InboundFile = { id: newId('att'), inbound_id: inboundId, path, name: basename(path), size: statSync(path).size, created_at: at };
    insert.run(file.id, file.inbound_id, file.path, file.name, file.size, file.created_at);
    return file;
  });
}

export function inboundFiles(ledger: Ledger, inboundId: string): InboundFile[] {
  const rows = ledger.db.prepare('SELECT * FROM inbound_files WHERE inbound_id=? ORDER BY rowid').all(inboundId) as InboundFile[];
  return rows.map((f) => ({ ...f, ...imageSize(f.path) }));
}

/** 这条话里能直接给大脑看的图：认得的格式、还在盘上、不超大。 */
export function inboundImages(ledger: Ledger, inboundId: string): BrainImage[] {
  return inboundFiles(ledger, inboundId).flatMap((f) => {
    const mime = IMAGE_MIME[extname(f.path).toLowerCase()];
    return mime && existsSync(f.path) && statSync(f.path).size <= IMAGE_MAX_BYTES ? [{ path: f.path, mime }] : [];
  });
}

/** 主人打的字后面接上每个文件一行。 */
export const withFileLines = (text: string, paths: string[]): string => [text, ...paths.map(fileLine)].filter(Boolean).join('\n');

/** 看板气泡里不要那几行路径：文件另有卡片。 */
export function withoutFileLines(text: string, files: InboundFile[]): string {
  const lines = new Set(files.map((f) => fileLine(f.path)));
  return text.split('\n').filter((line) => !lines.has(line)).join('\n');
}
