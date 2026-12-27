import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentFile, Via } from '@yuan/shared';
import { resolveHands } from '../src/agent/hands/paths.ts';
import type { ToolEnv, YuanTool } from '../src/agent/types.ts';
import { testConfig } from './helpers.ts';

export function handsEnv(over: { via?: Via; signal?: AbortSignal; home?: string; sandbox?: boolean; hostEnv?: NodeJS.ProcessEnv } = {}) {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-hands-')));
  const config = testConfig(dataDir, 'http://127.0.0.1:9');
  const attached: string[] = [];
  const env: ToolEnv = {
    dataDir,
    config,
    sandbox: over.sandbox ?? true,
    hands: over.home ? resolveHands(dataDir, config, over.home) : resolveHands(dataDir, config),
    turn: { who: { of: 'main', name: '主对话' }, turnId: 't1', threadId: 'th1', via: over.via ?? 'web', signal: over.signal ?? new AbortController().signal },
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...over.hostEnv },
    attach: (path) => { attached.push(path); return { id: 'f1', turn_id: 't1', ticket_id: null, path, name: path.split('/').pop() ?? path, size: 0, created_at: '' } satisfies AgentFile; },
  };
  return { dataDir, env, attached };
}

export async function call(tools: YuanTool[], name: string, args: object): Promise<string> {
  const tool = tools.find((t) => t.name === name);
  if (!tool) throw new Error(`没有工具 ${name}`);
  const r = await tool.execute('c1', args as never);
  return r.content.map((c) => ('text' in c ? c.text : '')).join('');
}
