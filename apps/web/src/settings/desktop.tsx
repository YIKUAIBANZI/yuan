// 设置 → 浏览器与电脑：元自带的浏览器、主人自己的 Chrome、网站权限；再往下是电脑操控。
import { BROWSER_API, BROWSER_ITEMS, BrowserGroups } from './browser.tsx';
import { COMPUTER_API, COMPUTER_ITEMS, ComputerGroups } from './computer.tsx';
import type { SettingsContext } from './sheet.tsx';

export const DESKTOP_APIS = [BROWSER_API, COMPUTER_API];
export const DESKTOP_ITEMS = { ...BROWSER_ITEMS, ...COMPUTER_ITEMS };

export function DesktopSection({ ctx }: { ctx: SettingsContext }) {
  return <div className="set-groups">
    <BrowserGroups ctx={ctx} />
    <ComputerGroups ctx={ctx} />
  </div>;
}
