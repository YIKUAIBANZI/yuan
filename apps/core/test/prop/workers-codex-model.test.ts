// Codex 进程一起来就带着配置的模型。
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, expect, it } from 'vitest';
import type { WorkerStart } from '@yuan/shared';
import { AcpAdapter } from '../../src/workers/acp-adapter.ts';
import { everyOne, product } from './kit.ts';

const fake = fileURLToPath(new URL('../fake-codex-agent.ts', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'yuan-prop-cx-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it('新会话和续做、放开和沙盒档，起进程的配置里 model 都等于派工的值，没给就没有', async () => {
  const cases = [...product([null, 'gpt-6.1-sol'], [false, true], [false, true])];
  const got = await Promise.all(cases.map(async ([model, resume, open], i) => {
    const log = join(dir, `${i}.jsonl`);
    const adapter = new AcpAdapter({ env: { PATH: process.env.PATH, HOME: dir }, command: { command: process.execPath, args: [fake, 'normal', log] }, startupTimeoutMs: 20_000 });
    const h = await adapter.start({ adapter: 'codex-acp', cwd: dir, executable: 'bundled', env: {}, model, prompt: 'p', ...(!open && { sandbox: {} }), ...(resume && { externalId: 'codex-session' }),
      onSpawn: () => {}, onSession: () => {}, onEvent: () => {}, onPermission: () => ({ allow: false, reason: 'x' }) } as WorkerStart);
    await h.result;
    const rows = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { kind?: string; env: Record<string, string>; method?: string });
    const config = JSON.parse(rows.find((r) => r.kind === 'env')?.env.CODEX_CONFIG ?? '') as { model?: string };
    return { model, resume, configured: config.model, resumed: rows.some((r) => r.method === 'session/resume') };
  }));
  const n = everyOne(got, ({ model, resume, configured, resumed }) => { expect(configured).toBe(model ?? undefined); expect(resumed).toBe(resume); });
  expect(n).toBe(8);
});
