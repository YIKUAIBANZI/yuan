// 模型平台不收我们的请求了（没钱、钥匙不认、型号没了）：重试没用，要主人去处理，出一张卡；哪天又答上了自己收掉。
import type { Ledger } from './db.ts';

const NAMES: Record<string, string> = { deepseek: 'DeepSeek', dashscope: '通义' };
const nameOf = (ledger: Ledger, provider: string): string => NAMES[provider]
  ?? (ledger.db.prepare('SELECT label FROM brain_models WHERE id=?').pluck().get(provider) as string | undefined) ?? provider;

/** 超时、限流、断网过一会儿就好，不算；算的给卡上那两句。通义欠费回 400、免费额度用完回 403，只能看原话。 */
function downCard(name: string, status: number | null | undefined, error: string): { title: string; text: string } | null {
  if (status === 402 || /Arrearage|FreeTierOnly|insufficient[_ ](?:balance|quota)/i.test(error)) return { title: `${name} 余额不足`, text: '充值后自动恢复，不用重启。' };
  if (status === 401) return { title: `${name} 不认这把钥匙`, text: '换一把就恢复。' };
  if (status === 403 || status === 404) return { title: `${name} 用不了`, text: `平台说：${error}` };
  return null;
}

export function noteModelHealth(ledger: Ledger, call: { provider: string; stop_reason: string; error_status?: number | null; error?: string | undefined }, now: Date): void {
  const { db } = ledger; const { provider } = call;
  if (call.stop_reason === 'stop') {
    db.prepare("UPDATE inbox_items SET status='resolved' WHERE kind='alert' AND status='open' AND id LIKE 'model-down:%' AND json_extract(body,'$.provider')=?").run(provider);
    return;
  }
  const card = downCard(nameOf(ledger, provider), call.error_status, call.error ?? '');
  if (!card) return;
  // 编号带上次答上的时刻：同一段坏着只出一张，主人关掉就不再冒；修好又坏是新的一张。
  const since = db.prepare("SELECT MAX(at) FROM model_calls WHERE provider=? AND stop_reason='stop'").pluck().get(provider) as string | null;
  db.prepare("INSERT OR IGNORE INTO inbox_items(id,kind,ref_id,body,status,created_at) VALUES(?,'alert',NULL,?,'open',?)")
    .run(`model-down:${provider}:${since ?? ''}`, JSON.stringify({ type: 'model_down', provider, ...card }), now.toISOString());
}
