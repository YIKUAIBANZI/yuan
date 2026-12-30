// 性质测试起假 CLI 大脑的共用搭法：真账本、真大脑代码，子进程是按剧本回话的假件。
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CliBrainOptions } from '../../src/agent/brain/claude.ts';
import type { BrainTurnInput } from '../../src/agent/brain/types.ts';
import type { YuanTool } from '../../src/agent/types.ts';
import { Ledger } from '../../src/ledger/db.ts';

export const FAKE_CLAUDE = fileURLToPath(new URL('./fake-claude-plan.mjs', import.meta.url));
export const FAKE_CODEX = fileURLToPath(new URL('./fake-codex-plan.mjs', import.meta.url));
export const toolOf = (name: string, description = name): YuanTool => ({ name, label: name, description, parameters: { type: 'object', properties: {} } as never,
  execute: async () => ({ content: [{ type: 'text', text: name }], details: {} }) });
export const marked = (plan: object) => `⟦${JSON.stringify(plan)}⟧`;

export function brainRig(fake = FAKE_CLAUDE) {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-prop-brain-'));
  const ledger = new Ledger(dir);
  const logFile = join(dir, 'fake.jsonl');
  const options: CliBrainOptions = { dataDir: dir, db: ledger.db, env: { PATH: process.env.PATH, HOME: dir }, bin: [process.execPath, fake, `--log=${logFile}`] };
  let n = 0;
  const input = (plan: object, extra: Partial<BrainTurnInput> = {}): BrainTurnInput => {
    n++;
    return { channel: 'web', turnId: `t${n}`, model: 'fake-model', effort: 'low', prompt: { stable: '', memory: '', summary: '', turn: '背景', system: '背景' }, history: [],
      pending: [{ id: `u${n}`, role: 'user', text: marked(plan), at: n, seq: n }], tools: [toolOf('echo')], blockTool: () => undefined, onEvent: () => {}, ...extra };
  };
  const logs = <T>(): T[] => existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as T) : [];
  const dispose = () => { ledger.close(); rmSync(dir, { recursive: true, force: true }); };
  return { dir, ledger, options, input, logs, dispose };
}
export const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
