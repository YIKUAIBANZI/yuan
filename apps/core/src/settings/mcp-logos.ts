// 连接器的图：agent/logos/ 里一家一个文件，文件名就是目录里的 id（组用组的 id，搜索那两家用 brave、tavily）。
import { readdirSync, readFileSync } from 'node:fs';
import { extname } from 'node:path';

const DIR = new URL('../agent/logos/', import.meta.url);
const TYPES: Record<string, string> = { '.svg': 'image/svg+xml', '.webp': 'image/webp' };
const files = new Map(readdirSync(DIR).filter((f) => TYPES[extname(f)]).map((f) => [f.slice(0, -extname(f).length), f]));

export const logoOf = (id: string): string | undefined => { const f = files.get(id); return f && `/api/settings/mcp/logo/${f}`; };
export function readLogo(file: string): { data: Uint8Array<ArrayBuffer>; type: string } | undefined {
  // 只认启动时读到的那几个名字：地址里带 ../ 的对不上。
  if (![...files.values()].includes(file)) return undefined;
  return { data: new Uint8Array(readFileSync(new URL(file, DIR))), type: TYPES[extname(file)] as string };
}
/** 直接写进网页里的图：回调页开在没登录看板的浏览器里，取不到上面那个地址。 */
export function inlineLogo(id: string): string | undefined {
  const logo = readLogo(files.get(id) ?? '');
  return logo && `data:${logo.type};base64,${Buffer.from(logo.data).toString('base64')}`;
}
