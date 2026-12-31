import { spawn } from 'node:child_process';
import { existsSync, readFileSync, statSync, openSync, readSync, closeSync } from 'node:fs';
import { homedir } from 'node:os';
import { extname } from 'node:path';
import type { Hono } from 'hono';
import { z } from 'zod';
import { TEXT_NAMES } from '@yuan/shared';
import type { AgentFile, CoreEvent, FileView, FilesResponse, OutputFile, ProfileResponse, SkillView, TextFileResponse, TextName } from '@yuan/shared';
import type { Config } from '../config.ts';
import type { Ledger } from '../ledger/db.ts';
import { resolveHands } from '../agent/hands/paths.ts';
import { saveSoul, soulPath, soulText } from '../soul.ts';
import { folderOf } from '../ui/result-card.ts';
import { sendFile } from './send-file.ts';
import { mountWebPage, pageUrl } from './web-page.ts';

const IMAGES: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml' };
const MEDIA: Record<string, string> = { '.pdf': 'application/pdf', '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm' };
const BIG = 1024 * 1024;
// 网页截一半就坏了，整份给（手机上读的是这份）。
const WEB = ['.html', '.htm'];
const HEAD = 200 * 1024;
const SNIFF = 8 * 1024;
const save = z.strictObject({ content: z.string(), base_mtime_ms: z.number(), force: z.boolean().optional() });

const openInFinder = (path: string) => { spawn('open', ['-R', path], { stdio: 'ignore', detached: true }).unref(); };
export const openFolder = (path: string) => { spawn('open', [path], { stdio: 'ignore', detached: true }).unref(); };

export function mountAgentPage(app: Hono, o: { dataDir: string; config: Config; ledger: Ledger; skills: () => SkillView[]; emit: (e: CoreEvent) => void; reveal?: (path: string) => void; openDir?: (path: string) => void }): void {
  const { dataDir, config, ledger } = o;
  const reveal = o.reveal ?? openInFinder;
  const openDir = o.openDir ?? openFolder;
  const home = homedir();
  const tilde = (p: string) => (p === home || p.startsWith(home + '/') ? '~' + p.slice(home.length) : p);

  app.get('/api/profile', (c) => {
    const h = resolveHands(dataDir, config);
    const roles = [['router', 'router'], ['fallback', 'fallback'], ['consolidate', 'consolidate']] as const;
    return c.json({
      name: config.agent.name,
      hands: { workspace: tilde(h.workspace), read: h.read.map(tilde), write: h.write.map(tilde) },
      skills: o.skills(),
      models: roles.map(([role, tier]) => ({ role, provider: config.models[tier]?.provider ?? null, model: config.models[tier]?.model ?? null })),
    } satisfies ProfileResponse);
  });

  const textFile = (name: TextName): TextFileResponse => {
    const p = soulPath(dataDir, name);
    // 0：他还没改过，给的是出厂那份。
    return { name, content: soulText(dataDir, name), mtime_ms: existsSync(p) ? statSync(p).mtimeMs : 0 };
  };
  const textName = (raw: string): TextName | null => (TEXT_NAMES as readonly string[]).includes(raw) ? (raw as TextName) : null;

  app.get('/api/texts/:name', (c) => {
    const name = textName(c.req.param('name'));
    return name ? c.json(textFile(name)) : c.json({ error: '没有这个文件' }, 404);
  });

  app.put('/api/texts/:name', async (c) => {
    const name = textName(c.req.param('name'));
    if (!name) return c.json({ error: '没有这个文件' }, 404);
    const b = save.safeParse(await c.req.json().catch(() => null));
    if (!b.success) return c.json({ error: '要 content 和 base_mtime_ms' }, 400);
    const disk = textFile(name);
    if (disk.mtime_ms !== b.data.base_mtime_ms && !b.data.force) return c.json({ error: 'conflict', disk }, 409);
    saveSoul(dataDir, name, b.data.content);
    return c.json(textFile(name));
  });

  const find = (id: string) => ledger.db.prepare('SELECT * FROM agent_files WHERE id=?').get(id) as AgentFile | undefined
    ?? ledger.db.prepare('SELECT id,NULL AS turn_id,NULL AS ticket_id,path,name,size,created_at FROM inbound_files WHERE id=?').get(id) as AgentFile | undefined;

  app.get('/api/files', (c) => c.json({
    files: ledger.db.prepare('SELECT f.*, t.title AS task FROM agent_files f LEFT JOIN tickets t ON t.id=f.ticket_id WHERE f.archived_at IS NULL ORDER BY f.created_at DESC, f.rowid DESC').all() as OutputFile[],
  } satisfies FilesResponse));

  // 只是不在任务详情里列；对话里的文件卡照样按 id 打开。主人传来的文件不认。
  app.post('/api/files/:id/archive', (c) => {
    const r = ledger.db.prepare('UPDATE agent_files SET archived_at=? WHERE id=? AND archived_at IS NULL').run(new Date().toISOString(), c.req.param('id'));
    if (r.changes === 0) return c.json({ error: '没有这个文件' }, 404);
    o.emit({ type: 'settings.changed', data: { key: 'archive' } });
    return c.body(null, 204);
  });

  app.get('/api/files/:id', (c) => {
    const f = find(c.req.param('id'));
    if (!f) return c.json({ error: '没有这个文件' }, 404);
    const page = pageUrl(f.id, f.path);
    return c.json({ ...f, exists: existsSync(f.path), ...(page && { page }) } satisfies FileView);
  });

  mountWebPage(app, (id) => find(id)?.path);

  app.get('/api/files/:id/raw', (c) => {
    const f = find(c.req.param('id'));
    if (!f || !existsSync(f.path)) return c.json({ error: '没有这个文件' }, 404);
    const ext = extname(f.path).toLowerCase();
    const image = IMAGES[ext];
    // SVG 能带脚本，直接打开这个地址就在看板同源跑；和图标接口一样上 sandbox。内嵌的 data: 位图和字体要放行，网络来源不放。
    if (image === 'image/svg+xml') return c.body(readFileSync(f.path), 200, { 'content-type': image,
      'content-security-policy': "default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'; sandbox", 'x-content-type-options': 'nosniff' });
    if (image) return c.body(readFileSync(f.path), 200, { 'content-type': image });
    const text = { 'content-type': 'text/plain; charset=utf-8' };
    if (WEB.includes(ext)) return c.body(readFileSync(f.path), 200, text);
    const buf = Buffer.alloc(HEAD);
    const fd = openSync(f.path, 'r');
    const got = readSync(fd, buf, 0, HEAD, 0);
    closeSync(fd);
    // 文字里不会有 NUL。截断只给文字：docx、zip 截一半就打不开了。
    const type = MEDIA[ext] ?? (buf.subarray(0, Math.min(got, SNIFF)).includes(0) ? 'application/octet-stream' : null);
    if (type) {
      c.header('Content-Type', type);
      c.header('X-Content-Type-Options', 'nosniff');
      return sendFile(c, f.path);
    }
    if (statSync(f.path).size <= BIG) return c.body(readFileSync(f.path), 200, text);
    return c.body(buf, 200, { ...text, 'x-truncated': '1' });
  });

  app.post('/api/files/:id/reveal', (c) => {
    const f = find(c.req.param('id'));
    if (!f || !existsSync(f.path)) return c.json({ error: '没有这个文件' }, 404);
    reveal(f.path);
    return c.body(null, 204);
  });

  // 任务的文件夹：在访达里打开工人干活的目录，代码和中间文件都在里面。
  app.post('/api/tasks/:id/folder', (c) => {
    const { folder } = folderOf(ledger, c.req.param('id'));
    if (!folder) return c.json({ error: '文件夹不在了' }, 404);
    openDir(folder);
    return c.body(null, 204);
  });
}
