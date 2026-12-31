import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { COMPLETION_CRITERIA, type WorkerAdapterKind } from '@yuan/shared';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { agentOf } from '../agent/brain/catalog.ts';
import { shellQuote } from '../command.ts';
import { loadYamlConfig } from '../config.ts';
import { platform } from '../platform/index.ts';
import { slashed } from '../platform/paths.ts';
import { inside, tokenizeBash, type WorkerTier } from './permission-policy.ts';
const text = z.string().refine((s) => s.trim().length > 0, '不能为空');
export const workersSchema = z.strictObject({
  // 默认不跑全量测试：它常撞时限、带进别人的失败，证明不了这次改动；全量只在派工时点名 tests_pass 才跑。
  completion: z.strictObject({ default_code_criteria: z.array(z.enum(COMPLETION_CRITERIA)).default(['new_commit', 'clean_tree', 'tests_prove']), ignore: z.array(text).default(['__pycache__/', '.pytest_cache/', 'node_modules/', '.DS_Store']) }).prefault({}),
  repo_test_commands: z.record(text.refine(isAbsolute, '必须为绝对路径'), text).default({}),
  repo_test_exempt: z.record(text.refine(isAbsolute, '必须为绝对路径'), text).default({}),
  // push_branch_preapprove（SPEC §5.9，ADR-040）：按 repo 绝对路径列 { remote, preapprove }，默认不预批，只能 Banz 亲手写。
  push: z.record(text.refine(isAbsolute, '必须为绝对路径'), z.strictObject({ remote: text.refine(s => /^[A-Za-z0-9._-]+$/.test(s) && !s.startsWith('-'), 'remote 只能写远端名').default('origin'), preapprove: z.boolean().default(false) })).default({}),
  // 工人表由模型页开着的提供方算出来（providerWorkers）；旧 workers.yaml 的 workers 段读到就丢，只留 Claude Code 命令行的路径。
  workers: z.record(z.string(), z.looseObject({ adapter: z.unknown(), executable: z.unknown() })).optional(),
  // Claude Code 命令行的路径；不写就从旧 workers 段里找，都没有是 claude。
  claude: text.optional(),
  bash_allow: z.array(text.refine((s) => { try { return tokenizeBash(s).length > 0; } catch { return false; } }, '命令前缀无效')),
  // 列在这里的目录（及其子目录）里的仓库用 v0 的命令白名单；其余仓库只靠沙盒，命令随便用。
  strict_dirs: z.array(text.refine(isAbsolute, '必须为绝对路径')).default([]),
  // 关着时工人不进沙盒，地板动作靠命令垫片拦；开着就是原来的沙盒档。
  sandbox: z.boolean().default(false),
  // 仓库白名单已取消；主人旧的 workers.yaml 里还写着它，读到就丢，不报错。
  repo_roots: z.unknown().optional(),
}).transform((w) => {
  const legacy = Object.values(w.workers ?? {}).find(v => v.adapter === 'claude-agent-acp')?.executable;
  delete w.repo_roots; delete w.workers;
  // 没有沙盒的系统上写了开也按关算。
  return { ...w, sandbox: w.sandbox && platform.info.can.sandbox, claude: w.claude ?? (typeof legacy === 'string' && legacy.trim() ? legacy : 'claude'), workers: {} as Record<string, Worker> };
});
export type WorkersRegistry = z.infer<typeof workersSchema>;
/** 派得了活的一家：名字 → 走哪个适配器、起哪个程序；model 只有子 agent 带（用哪个 API 模型）。 */
export type Worker = { adapter: WorkerAdapterKind; executable: string; agent?: string; model?: string | null };
export const loadWorkers = (path: string): WorkersRegistry => loadYamlConfig(path, workersSchema);
/** Claude 当工人叫这个名字，别的提供方工人名就是它在模型页的 id。 */
export const workerNameOf = (id: string): string => id === 'claude' ? 'claude-code' : id;

/** 工人表 = 模型页连着、没停用的提供方，按模型页的先后。不走 ACP 的本机 agent 只当大脑；走 API 的要真有这个模型。 */
export function providerWorkers(ids: string[], apiIds: string[], claude: string): Record<string, Worker> {
  const out: Record<string, Worker> = {};
  for (const id of ids) {
    if (id === 'claude') out[workerNameOf(id)] = { adapter: 'claude-agent-acp', executable: claude };
    else if (id === 'codex') out[id] = { adapter: 'codex-acp', executable: 'bundled' };
    else if (apiIds.includes(id)) out[id] = { adapter: 'yuan-agent', executable: 'bundled', model: id };
    else { const a = agentOf(id); if (a?.args) out[id] = { adapter: 'acp', agent: id, executable: a.command }; }
  }
  return out;
}

export function repoTestCommand(workers: WorkersRegistry, repo: string): string | undefined {
  const real = realpathSync(repo);
  for (const [path, command] of Object.entries(workers.repo_test_commands)) {
    try { if (realpathSync(path) === real) return command; } catch { /* 已失效的仓库配置不匹配。 */ }
  }
  return npmTest(real) ?? pythonUnittest(real);
}

// 没配就认仓库自己的 npm test；npm init 留的占位脚本不算。再没有就看是不是标准库 unittest 的 Python 仓库。
const NPM_PLACEHOLDER = 'echo "Error: no test specified" && exit 1';
function npmTest(repo: string): string | undefined {
  let pkg: { scripts?: { test?: unknown } } | null;
  try { pkg = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')) as typeof pkg; } catch { return undefined; } // 没有或读不懂，都当没有测试命令
  const test = pkg?.scripts?.test;
  return typeof test === 'string' && test.trim() && test.trim() !== NPM_PLACEHOLDER ? 'npm test' : undefined;
}

// 只认标准库 unittest：pytest 写法的文件交给 unittest 跑是「0 个测试」，退出码不为 0，不如当没有测试命令。
const IMPORTS_UNITTEST = /^\s*(import unittest|from unittest[\s.])/m;
const usesUnittest = (file: string) => IMPORTS_UNITTEST.test(readFileSync(file, 'utf8'));
function pythonUnittest(repo: string): string | undefined {
  for (const dir of ['tests', 'test']) {
    if (!statSync(join(repo, dir), { throwIfNoEntry: false })?.isDirectory()) continue;
    // discover 默认只找 test*.py，而且只往是包的子目录里走：走不到的那几个目录各起一条。
    // 目录是包就以仓库根为顶层导入，不是包就把目录本身放上 sys.path。
    const files = readdirSync(join(repo, dir), { recursive: true, encoding: 'utf8' }).filter((f) => /^test.*\.py$/.test(basename(f)));
    const isPackage = (d: string) => existsSync(join(repo, d, '__init__.py'));
    const starts = new Set(files.filter((f) => usesUnittest(join(repo, dir, f))).map((f) => {
      let start = dirname(join(dir, f));
      while (start !== dir && isPackage(start)) start = dirname(start);
      return start;
    }));
    if (starts.size) return [...starts].map(slashed).sort().map((d) => `${platform.shell.python} -m unittest discover -s ${/^[\w./-]+$/.test(d) ? d : shellQuote(d)}${isPackage(d) ? ' -t .' : ''}`).join(' && ');
  }
  const root = readdirSync(repo).filter((f) => /^test_.*\.py$|_test\.py$/.test(f) && usesUnittest(join(repo, f)));
  if (root.some((f) => f.startsWith('test_'))) return `${platform.shell.python} -m unittest discover -p "test_*.py"`;
  if (root.length) return `${platform.shell.python} -m unittest discover -p "*_test.py"`;
  return undefined;
}

export function repoTestExemption(workers: WorkersRegistry, repo: string): string | undefined {
  const real = realpathSync(repo);
  for (const [path, reason] of Object.entries(workers.repo_test_exempt)) {
    try { if (realpathSync(path) === real) return reason; } catch { /* 已失效的仓库配置不匹配。 */ }
  }
  return undefined;
}

export type RepoPush = { remote: string; preapprove: boolean };
// 和 repo_test_commands 一样按 realpath 匹配；没配就用 origin、不预批。
export function repoPush(workers: WorkersRegistry, repo: string): RepoPush {
  // 仓库路径不在了，按默认远端、不预批。
  let real: string; try { real = realpathSync(repo); } catch { return { remote: 'origin', preapprove: false }; }
  for (const [path, entry] of Object.entries(workers.push)) {
    try { if (realpathSync(path) === real) return entry; } catch { /* 已失效的仓库配置不匹配。 */ }
  }
  return { remote: 'origin', preapprove: false };
}

export function workerTier(workers: WorkersRegistry, repo: string): WorkerTier {
  const real = realpathSync(repo);
  return workers.strict_dirs.some((dir) => { try { return inside(realpathSync(dir), real); } catch { /* 已失效的目录配置不匹配。 */ return false; } }) ? 'strict' : looseTier(workers);
}
// 不在 strict_dirs 里的仓库和没仓库的任务都看沙盒开关。
export const looseTier = (workers: WorkersRegistry): WorkerTier => workers.sandbox ? 'sandbox' : 'open';
