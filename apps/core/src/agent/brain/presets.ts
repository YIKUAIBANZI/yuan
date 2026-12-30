// 「添加 API 模型」表单的预置：选一家就把接口格式和地址填好，模型 ID 从这家当下的型号里挑。
// 型号不写在这里：从 pi-ai 随版本带的模型目录里取，升 pi-ai 就跟着换。地址取目录里按量付费的那个；
// 目录里只有套餐专用地址的两家（智谱、通义）换成它们按量付费的兼容地址——套餐的 key 条款上只许在指定的编码工具里用。
import { ANTHROPIC_MODELS } from '@earendil-works/pi-ai/providers/anthropic.models';
import { DEEPSEEK_MODELS } from '@earendil-works/pi-ai/providers/deepseek.models';
import { GOOGLE_MODELS } from '@earendil-works/pi-ai/providers/google.models';
import { MINIMAX_CN_MODELS } from '@earendil-works/pi-ai/providers/minimax-cn.models';
import { MOONSHOTAI_CN_MODELS } from '@earendil-works/pi-ai/providers/moonshotai-cn.models';
import { OPENAI_MODELS } from '@earendil-works/pi-ai/providers/openai.models';
import { OPENROUTER_MODELS } from '@earendil-works/pi-ai/providers/openrouter.models';
import { QWEN_TOKEN_PLAN_CN_MODELS } from '@earendil-works/pi-ai/providers/qwen-token-plan-cn.models';
import { XAI_MODELS } from '@earendil-works/pi-ai/providers/xai.models';
import { XIAOMI_MODELS } from '@earendil-works/pi-ai/providers/xiaomi.models';
import { ZAI_MODELS } from '@earendil-works/pi-ai/providers/zai.models';
import type { ModelApi, ModelPreset } from '@yuan/shared';

type Cost = { input: number; cacheRead: number; cacheWrite: number; output: number };
type Entry = { id: string; name: string; cost: Cost };
type Source = { id: string; label: string; api: ModelApi; url: string; catalog: Record<string, Entry>; keep?: RegExp; drop?: RegExp };

// 带日期的快照（-20251001、-0731、-2024-08-06）和它不带日期的那个是同一个型号，只留后者。
const SNAPSHOT = /-(\d{8}|\d{4}|\d{4}-\d{2}-\d{2})$/;
const MOST = 20;

const SOURCES: Source[] = [
  { id: 'deepseek', label: 'DeepSeek', api: 'openai-completions', url: 'https://api.deepseek.com', catalog: DEEPSEEK_MODELS },
  { id: 'zhipu', label: '智谱 GLM', api: 'openai-completions', url: 'https://open.bigmodel.cn/api/paas/v4', catalog: ZAI_MODELS },
  { id: 'moonshot', label: 'Kimi', api: 'openai-completions', url: 'https://api.moonshot.cn/v1', catalog: MOONSHOTAI_CN_MODELS },
  { id: 'qwen', label: '通义千问', api: 'openai-completions', url: 'https://dashscope.aliyuncs.com/compatible-mode/v1', catalog: QWEN_TOKEN_PLAN_CN_MODELS, keep: /^qwen/ },
  { id: 'minimax', label: 'MiniMax', api: 'anthropic-messages', url: 'https://api.minimaxi.com/anthropic', catalog: MINIMAX_CN_MODELS },
  { id: 'xiaomi', label: '小米 MiMo', api: 'openai-completions', url: 'https://api.xiaomimimo.com/v1', catalog: XIAOMI_MODELS },
  { id: 'anthropic', label: 'Claude', api: 'anthropic-messages', url: 'https://api.anthropic.com', catalog: ANTHROPIC_MODELS },
  // 目录里 OpenAI 记的是 Responses 接口；这里走它的 Chat Completions，只列通用的对话型号。
  { id: 'openai', label: 'OpenAI', api: 'openai-completions', url: 'https://api.openai.com/v1', catalog: OPENAI_MODELS, keep: /^gpt-/, drop: /^gpt-4|codex|-pro$|cyber|chat-latest|daybreak/ },
  // 一个 key 用各家：只列它那批「~厂商/型号-latest」的别名，永远指向各家最新的。
  { id: 'openrouter', label: 'OpenRouter', api: 'openai-completions', url: 'https://openrouter.ai/api/v1', catalog: OPENROUTER_MODELS, keep: /^~/ },
];

/** 目录按 id 升序，倒过来新型号在前。 */
export const MODEL_PRESETS: ModelPreset[] = SOURCES.map(({ id, label, api, url, catalog, keep, drop }) => ({
  id, label, api, url,
  models: Object.values(catalog).filter((m) => !SNAPSHOT.test(m.id) && (!keep || keep.test(m.id)) && !drop?.test(m.id))
    .reverse().slice(0, MOST).map((m) => ({ id: m.id, label: m.name })),
}));

// 目录记成 0 的是套餐里的型号，不是不要钱：当没有单价。
// Google 和 xAI 不在表单里，只用来查价；排在前面，同名的以表单那几家为准。
const PRICED: Record<string, Entry>[] = [GOOGLE_MODELS, XAI_MODELS, ...SOURCES.map((s) => s.catalog)];
const COSTS = new Map(PRICED.flatMap((catalog) => Object.values(catalog)).filter((m) => m.cost.input > 0).map((m) => [m.id, m.cost]));
/** 表单里能选的这几家加上 Google、xAI，目录里记的每百万词元美元价。 */
export const catalogCost = (model: string): Cost | undefined => COSTS.get(model);
