// 第一次用：还没和元说过话的人，看板带着填称呼、挑大脑、挑工人、划条线、派第一件活。说过一句或者走完了，就再也不出现。
import type { Hono } from 'hono';
import { z } from 'zod';
import type { WelcomeResponse, WelcomeStep } from '@yuan/shared';
import type { Config } from '../config.ts';
import type { Ledger } from '../ledger/db.ts';
import { getSetting, setSetting } from '../settings/store.ts';

const STEPS: WelcomeStep[] = ['name', 'brain', 'workers', 'limits', 'job'];
const MONTH_CAPS = [null, 20, 50, 100];
// 都用不着先接什么、开什么权限，刚装好（沙盒开着）就能做完：「下载」沙盒里能看不能改，这件正好只看。
const FIRST_JOBS = ['做一个番茄钟网页，做完给我看', '查查最近一周 AI 圈的大事，整理成一页', '看看我的「下载」文件夹，说说怎么归类，先别动'];
const body = z.strictObject({ step: z.enum(['name', 'brain', 'workers', 'limits', 'job', 'done']) });

export function mountWelcome(app: Hono, ledger: Ledger, config: Config): void {
  app.get('/api/welcome', (c) => {
    const talked = ledger.db.prepare("SELECT 1 FROM inbound WHERE source='chat' LIMIT 1").get() !== undefined;
    const step = getSetting(ledger, 'welcome.step') ?? 'name';
    if (talked || step === 'done') return c.json({ show: false } satisfies WelcomeResponse);
    // 配置文件里已经写了模型的，大脑就是配好的，不问。
    const steps = STEPS.filter((s) => s !== 'brain' || !config.models.router);
    return c.json({ show: true, step: steps.includes(step) ? step : 'workers', steps, month_caps: MONTH_CAPS, jobs: FIRST_JOBS } satisfies WelcomeResponse);
  });
  app.post('/api/welcome', async (c) => {
    const input = body.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ error: '参数无效' }, 400);
    setSetting(ledger, 'welcome.step', input.data.step);
    return c.json({ ok: true });
  });
}
