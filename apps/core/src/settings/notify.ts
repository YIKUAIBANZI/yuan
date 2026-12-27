// 设置页「汇报」：汇报方式、主动消息的渠道先后，另外改名字。
import type { Hono } from 'hono';
import { z } from 'zod';
import { CHANNEL_IDS, REPORT_MODES, VIA_LABELS, type NotifyResponse, type ReportOption } from '@yuan/shared';
import { proactiveCandidates } from '../channels/sender.ts';
import { change, type SettingsDeps } from './http.ts';

const reportBody = z.strictObject({ mode: z.enum(REPORT_MODES) });
const orderBody = z.strictObject({ order: z.array(z.enum(CHANNEL_IDS)).refine(o => new Set(o).size === o.length) });
const nameBody = z.strictObject({ name: z.string().transform(s => s.trim()).pipe(z.string().min(1).max(20)) });

export const OPTIONS: ReportOption[] = [
  { id: 'phase', label: '每个阶段', sample: ['先把预约表整理出来了，正在核对日期。', '日期核对完了，下面排版。', '预约表做好了，一共 12 个人，已经放进文件夹。'] },
  { id: 'all_done', label: '仅完成时', sample: ['预约表做好了，一共 12 个人，已经放进文件夹。'] },
  { id: 'mute', label: '不通知', sample: [] },
];

function view(deps: SettingsDeps): NotifyResponse {
  const { ledger, channels, live } = deps;
  const connected = proactiveCandidates(ledger, channels, ledger.spokeVia()).filter(c => channels.connected(c));
  return {
    report: { mode: live.config.report.default_mode, options: OPTIONS },
    channels: connected.map(id => ({ id, label: VIA_LABELS[id] })),
  };
}

export function mountNotify(app: Hono, deps: SettingsDeps): void {
  app.get('/api/settings/notify', c => c.json(view(deps)));
  app.put('/api/settings/notify/report', async (c) => {
    const body = reportBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: '参数无效' }, 400);
    change(deps, 'report.mode', body.data.mode);
    return c.json(view(deps));
  });
  app.put('/api/settings/notify/channels', async (c) => {
    const body = orderBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: '参数无效' }, 400);
    change(deps, 'channels.order', body.data.order);
    return c.json(view(deps));
  });
  app.put('/api/settings/name', async (c) => {
    const body = nameBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: '名字要 1 到 20 个字' }, 400);
    change(deps, 'agent.name', body.data.name);
    return c.json({ name: body.data.name });
  });
}
