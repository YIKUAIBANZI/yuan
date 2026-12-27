import { SYSTEM_TIMEZONE } from '../../config.ts';
import { logFailure } from '../../log.ts';
import { redact } from '../../memory/redact.ts';
import type { BrainFailure } from './types.ts';

/** 接住了、按原路接着走的错，把真原因记进日志。供应商报错可能回显半截密钥，先遮。 */
export function noteFailure(dataDir: string, type: string, error: unknown, fields: Record<string, unknown> = {}): void {
  const cause = new Error(redact(error instanceof Error ? error.message : String(error)).text);
  if (error instanceof Error) { cause.name = error.name; cause.stack = redact(error.stack ?? '').text; }
  // 大脑这层拿不到配置里的时区，按系统的；它只决定日志落哪一天的文件。
  logFailure(dataDir, SYSTEM_TIMEZONE, type, cause, fields);
}

// 只认供应商的整句提示开头，正文里讨论 rate limit / 401 不算失败。
const PREFIXES = ['Usage Limit Reached', 'You have reached your current quota', "You've hit your limit", 'Rate limit reached', 'Rate limit exceeded', 'Too many requests', 'API Error:'];
export function providerFailure(text: string): BrainFailure | undefined {
  const t = text.trim();
  if (/^(?:Usage Limit Reached(?:\s|$|\/)|You have reached your current quota for this period\.|You've hit your limit(?:\s|$)|Rate limit (?:reached|exceeded)\b|Too many requests\b)/i.test(t)) return 'rate_limit';
  if (/^API Error:\s*429\b/i.test(t)) return 'rate_limit';
  if (/^API Error:\s*(?:401|403)\b/i.test(t)) return 'auth';
  if (/^API Error:\s*(?:Connection error|Request timed out|[45]\d\d\b)/i.test(t)) return 'other';
  return undefined;
}

// 供应商的错误也会逐字到达，尚未认全的开头不能先流出去。
export function mayBeProviderFailure(text: string): boolean {
  const t = text.trimStart().toLowerCase();
  return PREFIXES.some((p) => p.toLowerCase().startsWith(t) || t.startsWith(p.toLowerCase()));
}
