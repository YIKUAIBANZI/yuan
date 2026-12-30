// 自带浏览器的测试搭法：假浏览器服务 + 真的 browserGuard，网站规则随时可改（和设置页一样每次调用现读）。
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BrowserSites } from '@yuan/shared';
import type { Approver, PermissionAsk } from '../src/agent/brain/types.ts';
import { browserGuard } from '../src/agent/mcp-browser.ts';
import { startMcp, type Builtin, type McpHub } from '../src/agent/mcp.ts';
import type { ToolEnv } from '../src/agent/types.ts';

const BROWSER = fileURLToPath(new URL('./fakes/fake-browser-mcp.ts', import.meta.url));

export const toolEnv = (ownerAsked?: (s: string) => boolean) => ({ config: { agent: { name: '元' } }, turn: { who: { of: 'main', name: '主对话' }, turnId: 'turn-1', threadId: 'th', via: 'web', signal: new AbortController().signal }, ...(ownerAsked && { ownerAsked }) }) as unknown as ToolEnv;

export async function browserRig(sites: BrowserSites, allow = true, sitesNow?: () => BrowserSites, extra: Partial<Builtin> = {}, onAsk?: () => void) {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-br-'));
  mkdirSync(join(dataDir, 'config'));
  const state = { sites };
  const asks: PermissionAsk[] = [];
  const approve: Approver = async (ask) => { asks.push(ask); onAsk?.(); return allow ? { allow: true, reason: '' } : { allow: false, reason: '主人拒绝了。' }; };
  const builtin: Builtin = { name: 'browser', label: '浏览器', command: process.execPath, args: [BROWSER], page: true, guard: browserGuard(sitesNow ?? (() => state.sites)), ...extra };
  const hub: McpHub = await startMcp({ callbackUrl: () => 'http://localhost/oauth/callback', dataDir, env: { PATH: process.env.PATH, HOME: dataDir }, log: () => undefined, approve, builtins: [builtin] });
  const log = join(dataDir, 'browser-calls.jsonl');
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8') : '').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { tool: string; args: Record<string, unknown> });
  return { hub, dataDir, asks, calls, setSites: (s: BrowserSites) => { state.sites = s; } };
}

export const rules = (rs: [string, 'allow' | 'ask' | 'block'][], def: 'allow' | 'ask' = 'allow'): BrowserSites => ({ default: def, rules: rs.map(([site, mode]) => ({ site, mode })) });
