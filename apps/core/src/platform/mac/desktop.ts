import { execFileSync } from 'node:child_process';
import { hostname } from 'node:os';
import type { DesktopPort } from '../types.ts';
import { macChrome } from './chrome.ts';
import { macFolders } from './folders.ts';
import { macOpen } from './open.ts';
import { macPower } from './power.ts';

export function computerName(): string {
  try { return execFileSync('scutil', ['--get', 'ComputerName'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000 }).trim(); }
  catch { return hostname(); }
}

export const desktop = ({ dataDir, env }: { dataDir: string; env: NodeJS.ProcessEnv }): DesktopPort =>
  ({ folders: macFolders(env), power: macPower({ dataDir, env }), chrome: macChrome, open: macOpen });
