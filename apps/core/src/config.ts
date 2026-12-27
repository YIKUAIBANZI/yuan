import { readFileSync } from 'node:fs';
import { MODEL_APIS, REPORT_MODES } from '@yuan/shared';
import { loadAll, YAMLException } from 'js-yaml';
import { z } from 'zod';

/** 这台电脑的时区，启动时取一次；yuan.yaml 没写 timezone 就用它。 */
export const SYSTEM_TIMEZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

const nonempty = z.string().refine((value) => value.trim().length > 0, '不能为空');
export const watchdogSchema = z.strictObject({
  scan_interval_ms: z.number().int().positive().default(60000),
  no_events_min: z.number().positive().default(10),
  repeat_tool_calls: z.number().int().min(2).default(5),
  test_failures: z.number().int().min(2).default(5),
  timeout_min: z.number().positive().default(60),
  permission_wait_min: z.number().positive().default(30),
  // SPEC 未给预算数值；没有上限就不猜。配置上限却缺少用量时明确出卡。
  budget: z.strictObject({ tokens: z.number().int().positive().nullable().default(null), cost_usd: z.number().positive().nullable().default(null) }).prefault({}),
});
export type WatchdogConfig = z.infer<typeof watchdogSchema>;
const model = z.strictObject({ provider: nonempty, model: nonempty, thinking: z.enum(['off', 'low', 'high']).optional() }).nullable();
const key = z.discriminatedUnion('source', [
  z.strictObject({
    source: z.literal('env'),
    name: z.string().regex(/^YUAN_[A-Z0-9_]+$/, '必须是 YUAN_ 开头的大写环境变量名'),
  }),
  z.strictObject({ source: z.literal('keychain'), service: nonempty, account: nonempty }),
]);

export const MODEL_TIERS = ['router', 'fallback', 'consolidate'] as const;
// Jev 的默认地址和密钥位置；看板接 Jev 时也用这两样（settings/store.ts、http/brain.ts）。
export const JEV_URL = 'https://api.typesafe.ai';
export const JEV_KEY = { source: 'keychain', service: 'yuan', account: 'jev-key' } as const;

const searchProvider = (baseUrl: string, account: string) => z.strictObject({
  base_url: z.url({ error: '必须是合法 URL' }).default(baseUrl),
  key: key.default({ source: 'keychain', service: 'yuan', account }),
}).prefault({});

export const configSchema = z.strictObject({
  // persona 是 v0 的字段：只容忍、不生效，人设改读 soul/SOUL.md，doctor 提示删掉。
  agent: z.strictObject({ name: nonempty, persona: nonempty.optional(), device_id: nonempty }),
  // write 里的目录元可写，也可读；read 里的只能读；其余读写范围写死在 agent/hands/paths.ts。
  hands: z.strictObject({ write: z.array(nonempty).default([]), read: z.array(nonempty).default([]) }).prefault({}),
  // DeepSeek 搜索用的就是模型那把 key，默认指到同一个钥匙串条目。
  search: z.strictObject({
    brave: searchProvider('https://api.search.brave.com', 'brave-key'),
    tavily: searchProvider('https://api.tavily.com', 'tavily-key'),
    deepseek: searchProvider('https://api.deepseek.com', 'deepseek'),
  }).prefault({}),
  providers: z.record(nonempty, z.strictObject({
    base_url: z.url({ error: '必须是合法 URL' }),
    api: z.enum(MODEL_APIS),
    key,
  })),
  // intent 是 Jev（B4），不走 providers：它不是聊天接口。不配就不判意图。
  models: z.strictObject({
    router: model, fallback: model, consolidate: model,
    intent: z.strictObject({
      model: nonempty,
      base_url: z.url({ error: '必须是合法 URL' }).default(JEV_URL),
      key: key.default(JEV_KEY),
    }).optional(),
  }),
  report: z.strictObject({
    default_mode: z.enum(REPORT_MODES),
    digest_every_min: z.number().int().positive(),
  }),
  memory: z.strictObject({
    // 线索卡退役后不再生效；旧配置里还有这个键，只容忍。
    idle_note_min: z.number().int().positive().optional(),
    // D64：整理改事件触发。旧配置里的 consolidate_cron 只容忍、不生效，doctor 提示删掉。
    consolidate_cron: z.string().optional(),
    consolidate_idle_min: z.number().int().positive().default(30),
    consolidate_daily_max: z.number().int().min(0).default(1),
    // 上下文的预算改成代码里的常量；旧配置里这四个键只容忍、不生效。
    recent_raw_messages: z.number().int().positive().optional(),
    context_budget_tokens: z.number().int().positive().optional(),
    injection_budget_tokens: z.number().int().positive().optional(),
    injection_split: z.strictObject({ longterm: z.number().min(0).max(1), thread: z.number().min(0).max(1) }).optional(),
  }),
  model_rules: z.strictObject({ fallback_other_vendor: z.boolean().default(true) }).default({ fallback_other_vendor: true }),
  // Telegram 和 WhatsApp 走的代理；飞书不走。
  proxy: z.string().url().nullable().default(null),
  // 手机经哪台中继连进来；不写就没有手机这回事。
  phone: z.strictObject({ relay: z.string().regex(/^wss?:\/\//) }).optional(),
  http: z.strictObject({ bind: nonempty, port: z.number().int().min(1).max(65535) }),
  timezone: nonempty.default(SYSTEM_TIMEZONE),
}).superRefine((config, context) => {
  for (const tier of MODEL_TIERS) {
    const selected = config.models[tier];
    if (selected !== null && !Object.hasOwn(config.providers, selected.provider)) {
      context.addIssue({
        code: 'custom', path: ['models', tier, 'provider'], message: '引用的 provider 不存在于 providers',
      });
    }
  }
  const { router, fallback } = config.models;
  if (config.model_rules.fallback_other_vendor && router && fallback && sameVendor(config, router.provider, fallback.provider)) {
    context.addIssue({ code: 'custom', path: ['models', 'fallback', 'provider'], message: '备用档必须换一家厂商（D65）' });
  }
});

function host(url: string | undefined): string | undefined {
  try { return url ? new URL(url).hostname.toLowerCase() : undefined; } catch { return undefined; }
}
/** D65：provider 名相同或 base_url 主机相同即视为同一厂商。 */
function sameVendor(config: { providers: Record<string, { base_url: string }> }, a: string, b: string): boolean {
  if (a === b) return true;
  const ha = host(config.providers[a]?.base_url); const hb = host(config.providers[b]?.base_url);
  return ha !== undefined && ha === hb;
}

export type Config = z.infer<typeof configSchema>;

export class ConfigError extends Error {
  override name = 'ConfigError';
}

export function loadConfig(filePath: string): Config { return loadYamlConfig(filePath, configSchema); }

export function loadYamlConfig<T>(filePath: string, schema: z.ZodType<T>): T {
  let text: string;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch (error) {
    const missing = error instanceof Error && 'code' in error && error.code === 'ENOENT';
    throw new ConfigError(`${filePath}：${missing ? '配置文件不存在' : '无法读取配置文件'}`);
  }
  let documents: unknown[];
  try {
    documents = loadAll(text);
  } catch (error) {
    const location = error instanceof YAMLException && error.mark
      ? `（第 ${error.mark.line + 1} 行，第 ${error.mark.column + 1} 列）` : '';
    // 不回显解析器附带的源文本，避免错误配置中的密钥泄露。
    throw new ConfigError(`${filePath}：YAML 语法错误${location}`);
  }
  if (documents.length > 1) {
    throw new ConfigError(`${filePath}：YAML 语法错误，只允许一份配置文档`);
  }
  const value = documents[0];
  if (value === undefined || value === null) {
    throw new ConfigError(`${filePath}：配置为空，请填写配置内容`);
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const errors = parsed.error.issues.flatMap((issue) => {
      if (issue.code === 'unrecognized_keys') {
        return issue.keys.map((field) => `${[...issue.path, field].join('.')}：未知字段`);
      }
      return [`${issue.path.join('.') || '<根>'}：${issue.message}`];
    });
    throw new ConfigError(`${filePath}：配置校验失败\n${errors.join('\n')}`);
  }
  return parsed.data;
}
