import { spawn } from 'node:child_process';

/** 起一个有窗口的程序，不等它完：explorer 开成了也以 1 退出，浏览器不关就不退。detached：元退了它不跟着没。 */
export const launchGui = (exe: string, args: string[], verbatim = false): Promise<void> => new Promise((resolve, reject) => {
  const child = spawn(exe, args, { detached: true, stdio: 'ignore', windowsVerbatimArguments: verbatim });
  child.once('error', reject);
  child.once('spawn', () => { child.unref(); resolve(); });
});
const EXPLORER = `${process.env.SystemRoot ?? 'C:\\Windows'}\\explorer.exe`;
export const explorer = (args: string): Promise<void> => launchGui(EXPLORER, [args], true);
