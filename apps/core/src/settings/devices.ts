import type { Hono } from 'hono';
import type { DevicesResponse, PhoneInvite } from '@yuan/shared';
import { yuanCommand } from '../command.ts';
import type { SettingsDeps } from './http.ts';

/** 配对时按 User-Agent 认出是哪个客户端：Mac 壳（WKWebView，没有 Safari/ 和 Chrome/）、几个常见浏览器。 */
export function deviceLabel(ua: string | undefined): string {
  if (!ua) return '浏览器';
  if (ua.includes('Edg/')) return 'Edge';
  if (ua.includes('Firefox/')) return 'Firefox';
  if (ua.includes('Chrome/')) return 'Chrome';
  if (ua.includes('Safari/')) return 'Safari';
  if (ua.includes('AppleWebKit')) return 'Mac 应用';
  return '浏览器';
}

// 看板开着时长连接每 15 秒心跳一次并刷新 last_seen，错过两拍就当不在线。
const ONLINE_MS = 40000;
type Row = { id: string; label: string | null; last_seen: string | null; created_at: string };

export function mountDevices(app: Hono, deps: SettingsDeps): void {
  app.get('/api/settings/devices', (c) => {
    const current = c.get('boardSession');
    const rows = deps.ledger.db.prepare("SELECT id, label, last_seen, created_at FROM board_sessions WHERE revoked_at IS NULL AND expires_at > ? ORDER BY COALESCE(last_seen, created_at) DESC").all(new Date().toISOString()) as Row[];
    const devices = rows.map((r) => ({ id: r.id, label: r.label ?? '浏览器', current: r.id === current, online: r.last_seen !== null && Date.now() - Date.parse(r.last_seen) < ONLINE_MS, last_seen: r.last_seen, created_at: r.created_at }));
    devices.sort((a, b) => Number(b.current) - Number(a.current));
    return c.json({ devices, pair: yuanCommand(deps.dataDir, 'open'), ...(deps.phones && { phone: true }) } satisfies DevicesResponse);
  });
  app.post('/api/settings/devices/phone', async (c) => {
    if (!deps.phones) return c.json({ error: '没配中继' }, 404);
    // 连不上中继、没存口令都是主人能处理的事，把原话给他。
    try { return c.json(await deps.phones.pair() satisfies PhoneInvite); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : String(error) }, 502); }
  });
}
