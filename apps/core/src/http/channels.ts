import type { Hono } from 'hono';
import { z } from 'zod';
import { CHANNEL_IDS, type ChannelId, type ChannelsResponse } from '@yuan/shared';
import { askFeishu } from '../channels/feishu.ts';
import { KEYED, type ChannelManager } from '../channels/manager.ts';
import { askTelegram } from '../channels/telegram.ts';
import type { Ledger } from '../ledger/db.ts';
import { askError, channelSecret, KEY_ERROR, keychainEntry, MODEL_KEY_PATTERN, secretEnvName, SecretRefused, type RunSecurity } from '../secrets.ts';

/** 两家的接口地址；只有测试给，指到假平台。 */
export type ChannelApis = { telegram?: string; feishu?: string };
export type ChannelsDeps = {
  ledger: Ledger; manager: ChannelManager;
  security: { env: NodeJS.ProcessEnv; runSecurity?: RunSecurity };
  proxy: string | null; apis?: ChannelApis; log: (text: string) => void;
};

type Values = Record<string, string>;
type Ask = { ask: (values: Values) => Promise<void>; refused: string; down: string };
/** 存之前拿去问平台。平台不认、连不上，各给一句知道接下来改哪的话。 */
const asks = ({ proxy, apis }: ChannelsDeps): Partial<Record<ChannelId, Ask>> => ({
  telegram: {
    ask: (v) => askTelegram(v['telegram-bot-token'] as string, { proxy, apiBase: apis?.telegram }),
    refused: 'Telegram 不认这个 token，去 @BotFather 那里重新复制一份',
    down: proxy ? '连不上 Telegram，看看代理开着没' : '连不上 Telegram。这里的网络要走代理的话，写进 yuan.yaml 的 proxy，再重启元',
  },
  feishu: {
    ask: (v) => askFeishu(v['feishu-app-id'] as string, v['feishu-app-secret'] as string, { apiBase: apis?.feishu }),
    refused: '飞书不认这对 App ID 和 App Secret，去应用的「凭证与基础信息」重新复制一份',
    down: '连不上飞书，看看网络再试',
  },
});

/** 看板渠道页和 `yuan channels login`。鉴权走看板现有的同源、Host 和会话校验。 */
export function mountChannels(app: Hono, deps: ChannelsDeps): void {
  const { ledger, manager, security, log } = deps;
  const keychain = keychainEntry(security);
  const channel = (raw: string | undefined): ChannelId | undefined => (CHANNEL_IDS as readonly string[]).includes(raw ?? '') ? raw as ChannelId : undefined;
  const lastVia = () => {
    const via = ledger.spokeVia();
    return ledger.db.prepare("SELECT 1 FROM inbound WHERE source='chat'").get() ? via : null;
  };

  app.get('/api/channels', (c) => c.json({ channels: manager.views(), last_via: lastVia() } satisfies ChannelsResponse));

  app.post('/api/channels/:id/disconnect', async (c) => {
    const id = channel(c.req.param('id'));
    if (!id) return c.json({ error: '没有这个渠道' }, 404);
    await manager.disconnect(id);
    return c.json(manager.view(id));
  });
  app.post('/api/channels/:id/reconnect', async (c) => {
    const id = channel(c.req.param('id'));
    if (!id) return c.json({ error: '没有这个渠道' }, 404);
    await manager.reconnect(id);
    return c.json(manager.view(id));
  });
  app.post('/api/channels/:id/login', async (c) => {
    const id = channel(c.req.param('id'));
    if (!id) return c.json({ error: '没有这个渠道' }, 404);
    if (!await manager.login(id)) return c.json({ error: '这个渠道不用扫码' }, 400);
    return c.json(manager.view(id));
  });
  // 密钥只进不出：问过平台才进钥匙串，不回显，报错和日志里也没有它。
  app.put('/api/channels/:id/secrets', async (c) => {
    const id = channel(c.req.param('id'));
    if (!id) return c.json({ error: '没有这个渠道' }, 404);
    const keyed = KEYED[id]; const platform = asks(deps)[id];
    if (!keyed || !platform) return c.json({ error: '这个渠道不用填密钥' }, 400);
    const names = keyed.fields.map((f) => f.id);
    const body = z.strictObject({ values: z.strictObject(Object.fromEntries(names.map((name) => [name, z.string()]))) }).safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: '参数无效' }, 400);
    const values = Object.fromEntries(Object.entries(body.data.values).map(([name, value]) => [name, (value as string).trim()]));
    if (Object.values(values).some((value) => !MODEL_KEY_PATTERN.test(value))) return c.json({ error: KEY_ERROR }, 400);
    // 环境变量盖过钥匙串，存了也用不上。
    const fixed = names.map(secretEnvName).find((name) => security.env[name]?.trim());
    if (fixed) return c.json({ error: `密钥写在环境变量 ${fixed} 里，要在那边改` }, 400);
    try { await platform.ask(values); } catch (error) {
      log(`${id} 的密钥没验过：${askError(error, Object.values(values))}`);
      return c.json({ error: error instanceof SecretRefused ? platform.refused : platform.down }, 400);
    }
    const bot = (value: string | undefined) => value?.split(':')[0];
    const [first] = keyed.fields;
    const other = bot(await channelSecret(first.id, security)) !== bot(values[first.id]);
    for (const name of names) await keychain.set('yuan', name, values[name] as string);
    await manager.renew(id, other);
    return c.json(manager.view(id));
  });
}
