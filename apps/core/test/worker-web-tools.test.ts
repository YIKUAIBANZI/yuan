import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { WORKER_TOOLS, validInit } from '../src/workers/acp-adapter.ts';
import { buildWorkerEnv } from '../src/workers/env.ts';
import { CODEX_CONFIG, CODEX_OPEN_CONFIG, buildCodexEnv } from '../src/workers/codex.ts';
import { resolveHands } from '../src/agent/hands/paths.ts';
import { testConfig } from './helpers.ts';
import { permissionPolicy, plainPermissionPolicy } from '../src/workers/permission-policy.ts';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-web-tools-')));
const cwd = join(root, 'wt'); const tmp = join(root, 'tmp'); mkdirSync(cwd); mkdirSync(tmp);
const req = (name: string, rawInput: Record<string, unknown>) => ({ toolCall: { name, rawInput } });
const init = (tools: string[]) => ({ type: 'system', subtype: 'init', permissionMode: 'default', tools, mcp_servers: [], model: 'm' });

it('init 工具正好九个才开工', () => {
  expect(validInit(init([...WORKER_TOOLS].reverse()))).toBe(true);
  expect(validInit(init(WORKER_TOOLS.slice(1)))).toBe(false);
  expect(validInit(init([...WORKER_TOOLS, 'Task']))).toBe(false);
});

it('有仓库：Glob/Grep 限工作目录，联网工具 strict 拒、sandbox 放', () => {
  const p = (r: unknown, tier: 'strict' | 'sandbox' = 'sandbox') => permissionPolicy(r, cwd, [], tier).allow;
  expect(p(req('Grep', { pattern: 'x', path: cwd }))).toBe(true);
  expect(p(req('Grep', { pattern: 'x' }))).toBe(true);
  expect(p(req('Grep', { pattern: 'x', path: root }))).toBe(false);
  expect(p(req('Glob', { pattern: '**/*.ts', path: cwd }))).toBe(true);
  expect(p(req('Glob', { pattern: '../*.ts', path: cwd }))).toBe(false);
  expect(p(req('Glob', { pattern: '/etc/*', path: cwd }))).toBe(false);
  expect(p(req('WebSearch', { query: 'q', mode: 'standard' }))).toBe(true);
  expect(p(req('WebFetch', { url: 'https://a.b', prompt: 'p' }))).toBe(true);
  expect(p(req('WebSearch', { query: 'q' }), 'strict')).toBe(false);
  expect(p(req('WebFetch', { url: 'https://a.b', prompt: 'p' }), 'strict')).toBe(false);
  expect(p(req('Task', {}))).toBe(false);
});

it('没仓库：Glob/Grep 限可读范围，联网工具放行', () => {
  const scope = { hands: resolveHands(join(root, 'data'), testConfig(join(root, 'data'), 'http://127.0.0.1:1'), join(root, 'home')), taskDir: cwd, tmp };
  const p = (r: unknown) => plainPermissionPolicy(r, scope).allow;
  expect(p(req('Grep', { pattern: 'x', path: cwd }))).toBe(true);
  expect(p(req('Grep', { pattern: 'x' }))).toBe(true);
  expect(p(req('Glob', { pattern: '*.md', path: tmp }))).toBe(true);
  expect(p(req('Grep', { pattern: 'x', path: root }))).toBe(false);
  expect(p(req('Glob', { pattern: '../*', path: cwd }))).toBe(false);
  expect(p(req('WebSearch', { query: 'q', mode: 'standard' }))).toBe(true);
  expect(p(req('WebFetch', { url: 'https://a.b', prompt: 'p' }))).toBe(true);
});

it('环境变量：Claude 固定 Task 工具组，Codex 带联网搜索配置', () => {
  expect(buildWorkerEnv({ PATH: '/usr/bin' }, '/bin/echo').CLAUDE_CODE_ENABLE_TASKS).toBe('0');
  const env = buildCodexEnv({ PATH: '/usr/bin' }, { binary: '/x/codex' } as never, '/h', {});
  expect(JSON.parse(env.CODEX_CONFIG ?? '')).toEqual(CODEX_CONFIG);
});

it('Codex 配了模型：放开档和沙盒档的启动配置都带 model；没配就没有这个键', () => {
  const build = (open: boolean, model: string | null) => JSON.parse(buildCodexEnv({ PATH: '/usr/bin' }, { binary: '/x/codex' } as never, '/h', {}, open, model).CODEX_CONFIG ?? '') as Record<string, unknown>;
  expect(build(false, 'gpt-6.1-sol')).toEqual({ ...CODEX_CONFIG, model: 'gpt-6.1-sol' });
  expect(build(true, 'gpt-6.1-sol')).toEqual({ ...CODEX_OPEN_CONFIG, model: 'gpt-6.1-sol' });
  expect(build(false, null)).not.toHaveProperty('model');
  expect(build(true, null)).not.toHaveProperty('model');
});
