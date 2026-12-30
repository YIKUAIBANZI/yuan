// 走 API 密钥的几家的单色标：icons/ 里一家一个，文件名是预置的 id。Claude 和 OpenAI 用本机那两家 CLI 的。
// 都只有一两 KB，直接写成 data: 跟着数据给：左栏那圈额度首屏就要画，不为它多取一趟。
import { readdirSync, readFileSync } from 'node:fs';
import { iconOf } from './catalog.ts';
import { MODEL_PRESETS } from './presets.ts';

const DIR = new URL('./icons/', import.meta.url);
const ICONS = new Map(readdirSync(DIR).map((f) => [f.replace(/\.svg$/, ''), `data:image/svg+xml,${encodeURIComponent(readFileSync(new URL(f, DIR), 'utf8'))}`]));
const BORROWED: Record<string, string> = { anthropic: 'claude', openai: 'codex' };

export const presetIcon = (id: string): string | undefined => (BORROWED[id] ? iconOf(BORROWED[id]) : ICONS.get(id));
/** 主人自己加的模型：连的是预置里哪一家，就用哪一家的图标。 */
export function iconAt(url: string): string | undefined {
  const { host } = new URL(url);
  const preset = MODEL_PRESETS.find((p) => new URL(p.url).host === host);
  return preset && presetIcon(preset.id);
}
