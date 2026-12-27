// 主人自己的头像图：存在数据目录的 looks/，按内容起名。谁在用哪张记在 bots.look 和设置 agent.look。
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Hono } from 'hono';
import { z } from 'zod';
import { LOOK_SHAPES, LOOK_TINTS, type Look, type LookImage } from '@yuan/shared';
import { change, type SettingsDeps } from './http.ts';

const MAX_BYTES = 3 * 1024 * 1024;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const image = z.string().regex(/^[0-9a-f]{16}\.png$/);
export const lookBody: z.ZodType<Look> = z.union([z.strictObject({ shape: z.enum(LOOK_SHAPES), tint: z.enum(LOOK_TINTS) }), z.strictObject({ image })]);
const upload = z.strictObject({ data: z.base64() });

export function mountLooks(app: Hono, deps: SettingsDeps): void {
  const dir = join(deps.dataDir, 'looks');
  app.post('/api/looks', async (c) => {
    const body = upload.safeParse(await c.req.json().catch(() => null));
    const bytes = body.success ? Buffer.from(body.data.data, 'base64') : null;
    if (!bytes?.subarray(0, PNG.length).equals(PNG)) return c.json({ error: '请选择 PNG 图片' }, 400);
    if (bytes.length > MAX_BYTES) return c.json({ error: '图片过大' }, 413);
    const name = `${createHash('sha256').update(bytes).digest('hex').slice(0, 16)}.png`;
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name), bytes);
    return c.json({ image: name } satisfies LookImage, 201);
  });
  app.get('/api/looks/:image', (c) => {
    const name = image.safeParse(c.req.param('image'));
    const path = name.success ? join(dir, name.data) : null;
    if (!path || !existsSync(path)) return c.json({ error: '图片不存在' }, 404);
    return c.body(readFileSync(path), 200, { 'content-type': 'image/png', 'cache-control': 'private, max-age=31536000, immutable' });
  });
  app.put('/api/settings/look', async (c) => {
    const body = lookBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: '要 {shape, tint} 或 {image}' }, 400);
    change(deps, 'agent.look', body.data);
    return c.json(body.data);
  });
}
