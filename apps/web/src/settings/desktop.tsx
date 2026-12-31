// 设置 → 浏览器与电脑：元自带的浏览器、主人自己的 Chrome、网站权限；再往下是电脑操控。
import type { MachineInfo } from '@yuan/shared';
import { useMachine } from '../machine.ts';
import { BROWSER_API, BROWSER_ITEMS, BrowserGroups } from './browser.tsx';
import { COMPUTER_API, COMPUTER_ITEMS, ComputerGroups } from './computer.tsx';
import type { SettingsContext } from './sheet.tsx';

export const DESKTOP_APIS = [BROWSER_API, COMPUTER_API];
export const desktopItems = ({ can }: MachineInfo) => ({ ...BROWSER_ITEMS, ...can.computer && COMPUTER_ITEMS });

export function DesktopSection({ ctx }: { ctx: SettingsContext }) {
  const { can } = useMachine();
  return <div className="set-groups">
    <BrowserGroups ctx={ctx} />
    {can.computer && <ComputerGroups ctx={ctx} />}
  </div>;
}
