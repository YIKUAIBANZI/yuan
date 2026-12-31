import { hostname } from 'node:os';
import type { DesktopPort } from '../types.ts';
import { windowsChrome } from './chrome.ts';
import { windowsFolders } from './folders.ts';
import { windowsOpen } from './open.ts';
import { windowsPower } from './power.ts';

export const computerName = hostname;
export const desktop = ({ dataDir, env }: { dataDir: string; env: NodeJS.ProcessEnv }): DesktopPort =>
  ({ folders: windowsFolders, power: windowsPower({ dataDir, env }), chrome: windowsChrome, open: windowsOpen });
