// 按量付费的没有「还剩百分之几」，只有账户余额。接口形状来自 https://api-docs.deepseek.com/api/get-user-balance/ ，金额是字符串，一种币一条。
import type { Yuan } from '../yuan.ts';
import type { ApiModel } from './api-models.ts';

export type Balance = { text: string; empty: boolean };
type Reply = { is_available: boolean; balance_infos: { currency: string; total_balance: string }[] };

const HOST = 'api.deepseek.com';
const SIGNS: Record<string, string> = { CNY: '¥', USD: '$' };

export const isDeepseek = (m: ApiModel): boolean => new URL(m.spec.baseUrl).hostname === HOST;

/** 配置文件那家和模型页加的都可能是 DeepSeek：用第一个存了 key 的。 */
export async function deepseekBalance(yuan: Pick<Yuan, 'apiModels' | 'apiModel'>, get: typeof fetch = fetch): Promise<Balance | null> {
  for (const { id } of yuan.apiModels().filter(isDeepseek)) {
    const key = (await yuan.apiModel(id))?.apiKey;
    if (!key) continue;
    const r = await get(`https://${HOST}/user/balance`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10_000) });
    if (!r.ok) throw new Error(`DeepSeek 余额接口回 HTTP ${r.status}`);
    const { is_available, balance_infos: all } = await r.json() as Reply;
    const some = all.filter((b) => Number(b.total_balance) !== 0);
    return { text: (some.length ? some : all.slice(0, 1)).map((b) => `${SIGNS[b.currency] ?? `${b.currency} `}${b.total_balance}`).join(' + '), empty: !is_available };
  }
  return null;
}
