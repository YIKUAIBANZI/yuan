// 每百万 token 的美元价。走 API 密钥的按型号认，是真花的钱；本机 agent（claude、codex、antigravity 这些）走它自己的账号，costUsd 给 null，
// 用量页按下面的公开 API 价估一个「要是按量付费得多少」。
import { agentOf } from '../agent/brain/catalog.ts';
import { catalogCost } from '../agent/brain/presets.ts';

// 来源 https://api-docs.deepseek.com/quick_start/pricing ，2026-11-25 核对：DeepSeek 分高峰/低谷两档，表里是高峰价，低谷减半。
// 没有单独缓存写入价的，按 input 算。offPeak 是低谷时段的折扣，不分时段的模型不写。
type Price = { input: number; cacheRead: number; cacheWrite?: number; output: number; offPeak?: number };
const PRICES: Record<string, Price> = {
  'deepseek-flash': { input: 0.30, cacheRead: 0.006, output: 1.20, offPeak: 0.5 },
  // 旧名还能用，官方按 flash 价计。
  'deepseek-v4-flash': { input: 0.30, cacheRead: 0.006, output: 1.20, offPeak: 0.5 },
  'deepseek-v4-pro': { input: 1.32, cacheRead: 0.044, output: 3.96, offPeak: 0.5 },
  // Jev（意图分类）：来源 https://docs.typesafe.ai/models.md ，2026-11-25 核对。只收输入，输出不收费，不分时段。
  'jev-1.14.0': { input: 0.042, cacheRead: 0.042, output: 0 },
};

// Claude 公开价：https://platform.claude.com/docs/en/about-claude/pricing ，2026-12-04 核对。缓存写入取 5 分钟档；
// Haiku 只取 10 万词元以内那档。型号名带版本和日期，按名字里含哪个系列匹配，先匹配到的算。
const CLAUDE: [string, Price][] = [
  ['fable', { input: 8, cacheRead: 0.20, cacheWrite: 10, output: 40 }],
  ['opus', { input: 4, cacheRead: 0.20, cacheWrite: 5, output: 20 }],
  ['sonnet', { input: 2, cacheRead: 0.10, cacheWrite: 2.50, output: 10 }],
  ['haiku', { input: 0.10, cacheRead: 0.01, cacheWrite: 0.125, output: 0.50 }],
];
// OpenAI 公开价：https://developers.openai.com/api/docs/pricing ，2026-12-30 核对，标准档、27.2 万词元以内那档；缓存写入取 30 分钟档，官方没列的按 input 算。
const CODEX: Record<string, Price> = {
  'gpt-6.3-astra': { input: 8, cacheRead: 0.40, cacheWrite: 10, output: 40 },
  'gpt-6.2-astra': { input: 8, cacheRead: 0.40, cacheWrite: 10, output: 40 },
  'gpt-6.2-sol': { input: 2, cacheRead: 0.10, cacheWrite: 2.50, output: 10 },
  'gpt-6-astra': { input: 10, cacheRead: 1, cacheWrite: 12.50, output: 50 },
  'gpt-6.1-sol': { input: 2, cacheRead: 0.10, cacheWrite: 2.50, output: 10 },
  'gpt-6.1-terra': { input: 1, cacheRead: 0.05, cacheWrite: 1.25, output: 5 },
  'gpt-6-luna': { input: 0.10, cacheRead: 0.01, cacheWrite: 0.125, output: 0.50 },
  'gpt-6-sol': { input: 2, cacheRead: 0.20, cacheWrite: 2.50, output: 10 },
  'gpt-5.6-sol': { input: 5, cacheRead: 0.50, cacheWrite: 6.25, output: 30 },
  'gpt-5.6-terra': { input: 2, cacheRead: 0.20, cacheWrite: 2.50, output: 12 },
  'gpt-5.6-luna': { input: 0.20, cacheRead: 0.02, cacheWrite: 0.25, output: 1.20 },
  'gpt-5.3-codex': { input: 1.75, cacheRead: 0.175, output: 14 },
};
// Gemini 公开价：https://aistudio.google.com/docs/pricing ，2026-12-30 核对，标准档，没有单独的缓存写入价。
// 2027-01-12 起 Gemini 4 的缓存写入按输入价 1.25 倍收，到时要补 cacheWrite。
const GEMINI: Record<string, Price> = {
  'gemini-4-carbon': { input: 4, cacheRead: 0.20, output: 20 },
  'gemini-4-neon': { input: 3, cacheRead: 0.15, output: 15 },
  'gemini-helium': { input: 1.50, cacheRead: 0.075, output: 7.50 },
  'gemini-4-hydrogen': { input: 1.50, cacheRead: 0.075, output: 7.50 },
};

// 高峰时段（同一来源同日核对）：UTC 周一到周五 01:00–04:00、06:00–10:00，即北京时间 9–12 点、14–18 点。
// 官方说节假日按低谷计，这里没有节假日历，节假日高峰时段会按高峰价高估。
const PEAK_UTC_HOURS: readonly (readonly [number, number])[] = [[1, 4], [6, 10]];

function peak(at: Date): boolean {
  const day = at.getUTCDay(); const hour = at.getUTCHours();
  return day >= 1 && day <= 5 && PEAK_UTC_HOURS.some(([from, to]) => hour >= from && hour < to);
}

export type CallUsage = { input: number; cacheRead: number; cacheWrite: number; output: number };
export type PriceParts = { parts: { input: number; cache_read: number; cache_write: number; output: number }; saved: number; estimated: boolean };

const claudeFamily = (model: string) => CLAUDE.find(([family]) => model.toLowerCase().includes(family))?.[1];

// 先认一模一样的型号，最后才按 Claude 的系列猜：老型号比同系列的新型号贵（haiku-4-5 是 haiku-5-5 的十倍），真钱不能按新价算。
function keyPrice(model: string): Price | undefined {
  const cost = catalogCost(model);
  return CODEX[model] ?? GEMINI[model] ?? (cost && { input: cost.input, cacheRead: cost.cacheRead || cost.input, cacheWrite: cost.cacheWrite || cost.input, output: cost.output }) ?? claudeFamily(model);
}

function priceOf(provider: string, model: string): { p: Price; estimated: boolean } | null {
  const p = provider === 'claude' ? claudeFamily(model) : PRICES[model] ?? keyPrice(model);
  // 本机 agent 用它自己的账号，不是元花的钱，只估个价。
  return p ? { p, estimated: agentOf(provider) !== undefined } : null;
}

/** 四种词元各花多少美元，和走缓存比全按输入价省下多少。本机 agent 的按公开价估（estimated）；不认识的型号给 null。 */
export function priceParts(provider: string, model: string, u: CallUsage, at: Date): PriceParts | null {
  const found = priceOf(provider, model);
  if (!found) return null;
  const { p } = found;
  const k = (p.offPeak === undefined || peak(at) ? 1 : p.offPeak) / 1e6;
  const write = p.cacheWrite ?? p.input;
  return {
    parts: { input: u.input * p.input * k, cache_read: u.cacheRead * p.cacheRead * k, cache_write: u.cacheWrite * write * k, output: u.output * p.output * k },
    saved: u.cacheRead * (p.input - p.cacheRead) * k,
    estimated: found.estimated,
  };
}

/** 真花出去的钱：本机 agent 和不认识的型号是 null。 */
export function costUsd(provider: string, model: string, u: CallUsage, at: Date): number | null {
  const r = priceParts(provider, model, u, at);
  if (!r || r.estimated) return null;
  return r.parts.input + r.parts.cache_read + r.parts.cache_write + r.parts.output;
}
