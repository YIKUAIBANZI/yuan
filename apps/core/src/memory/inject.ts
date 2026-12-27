// intro：初识读来、主人还没认的；排最后，超预算时最先让位。
type PrefixInput = { index: string; profile: string; preferences: string; taste: string; intro?: string };
const keys = ['index', 'profile', 'preferences', 'taste', 'intro'] as const;
type Key = typeof keys[number];
const labels: Record<Key, string> = { index: 'MEMORY.md', profile: 'profile.md', preferences: 'preferences.md', taste: '品味', intro: '读来的，主人没确认过' };

export function estimateTokens(text: string): number {
  let cjk = 0; let other = 0;
  for (const c of text) {
    if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff00-\uffef]/u.test(c)) cjk++;
    else other++;
  }
  return cjk + Math.ceil(other / 4);
}
// 记忆块会转义这三个字符，预算按最终载荷估算。
const payloadTokens = (text: string) => estimateTokens(text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;'));
function render(input: PrefixInput): string {
  return keys.flatMap(k => { const v = input[k]; return v ? [`### ${labels[k]}\n${v}${/[\r\n]$/.test(v) ? '' : '\n'}`] : []; }).join('');
}
function dropLine(text: string): string {
  const lines = text.match(/[^\r\n]*(?:\r\n|\n|\r|$)/g)?.filter(Boolean) ?? [];
  lines.pop(); return lines.join('');
}
function mark(truncated: string[], key: string): void { if (!truncated.includes(key)) truncated.push(key); }
function budgetValue(budget: number): number {
  if (!Number.isSafeInteger(budget) || budget < 0) throw new Error('注入预算必须为非负整数');
  return budget;
}

export function assembleMemoryPrefix(input: PrefixInput, budgetTokens: number): { text: string; tokens: number; truncated: string[] } {
  const budget = budgetValue(budgetTokens); const kept = { ...input }; const truncated: string[] = [];
  for (const key of ['intro', 'taste', 'index', 'preferences', 'profile'] as const) {
    while (kept[key] && payloadTokens(render(kept)) > budget) { kept[key] = dropLine(kept[key] ?? ''); mark(truncated, key); }
  }
  const text = render(kept); return { text, tokens: payloadTokens(text), truncated };
}

