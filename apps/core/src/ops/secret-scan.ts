import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { platform } from '../platform/index.ts';
import { redact } from '../memory/redact.ts';

// 推送前扫密钥（ADR-040）：用 gitleaks 8.30.1（MIT）扫 base..sha 这几个提交。
// 仓库里的 .gitleaks.toml / .gitleaksignore / gitleaks:allow 注释都由工人可写，一律不认：
// 配置用 core 自己写的临时文件（只扩展默认规则），忽略文件指向空的临时目录，并加 --ignore-gitleaks-allow。
// fail closed：命令缺失、超时、退出码不是 0/1、报告读不出，全部算没扫成，不推。

export type RunResult = { status: number | null; stdout: string; stderr: string; timedOut: boolean; error?: string };
export type RunCommand = (command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number }) => Promise<RunResult>;

export const runCommand: RunCommand = (command, args, { cwd, env, timeoutMs }) => new Promise((resolve) => {
  let stdout = ''; let stderr = ''; let timedOut = false; let settled = false;
  const done = (result: RunResult) => { if (!settled) { settled = true; clearTimeout(timer); resolve(result); } };
  // 单独成进程组：超时连孙进程一起杀；孙进程占着管道也不等，杀完就按超时返回。
  const child = platform.proc.startGroup(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const timer = setTimeout(() => {
    timedOut = true;
    if (child.pid) platform.proc.kill(child.pid);
    child.stdout.destroy(); child.stderr.destroy();
    done({ status: null, stdout, stderr, timedOut });
  }, timeoutMs);
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => { if (stdout.length < 1_000_000) stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { if (stderr.length < 1_000_000) stderr += chunk; });
  child.once('error', (error) => done({ status: null, stdout, stderr, timedOut, error: error.message }));
  child.once('close', (status) => done({ status, stdout, stderr, timedOut }));
});

export type SecretHit = { file: string; line: number | null; rule: string };
export type SecretScan =
  | { ok: true; version: string | null; exitCode: 0 }
  | { ok: false; version: string | null; exitCode: number | null; hits: SecretHit[]; reason: string };

export const GITLEAKS_CONFIG = '[extend]\nuseDefault = true\n';

/** 扫 base..sha；logOpts 直接交给 git log 选提交（元自己 git push 时扫还没上远端的那些）。 */
export async function scanCommits(options: { worktree: string; binary?: string; timeoutMs?: number; run?: RunCommand } & ({ base: string | null; sha: string } | { logOpts: string })): Promise<SecretScan> {
  const binary = options.binary ?? 'gitleaks'; const run = options.run ?? runCommand; const timeoutMs = options.timeoutMs ?? 60000;
  const scratch = mkdtempSync(join(tmpdir(), 'yuan-gitleaks-'));
  // 环境只给 PATH 和临时 HOME：不读 Banz 的全局配置，也不带任何 key。
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: scratch, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  try {
    const versionRun = await run(binary, ['version'], { cwd: scratch, env, timeoutMs: Math.min(timeoutMs, 10000) });
    if (versionRun.timedOut) return { ok: false, version: null, exitCode: null, hits: [], reason: '扫密钥的工具（gitleaks）超时，状态未知' };
    if (versionRun.error || versionRun.status !== 0) return { ok: false, version: null, exitCode: versionRun.status, hits: [], reason: '扫密钥的工具（gitleaks）缺失或无法运行' };
    const version = /\d+\.\d+\.\d+/.exec(versionRun.stdout)?.[0] ?? null;
    if (!version) return { ok: false, version: null, exitCode: versionRun.status, hits: [], reason: '扫密钥的工具（gitleaks）版本读不出' };
    const config = join(scratch, 'gitleaks.toml'); const report = join(scratch, 'report.json');
    writeFileSync(config, GITLEAKS_CONFIG, { mode: 0o600 });
    const range = 'logOpts' in options ? options.logOpts : options.base ? `${options.base}..${options.sha}` : options.sha;
    const result = await run(binary, ['git', options.worktree, '--log-opts', range, '--config', config, '--gitleaks-ignore-path', scratch, '--ignore-gitleaks-allow',
      '--redact', '--report-format', 'json', '--report-path', report, '--no-banner', '--exit-code', '1'], { cwd: scratch, env, timeoutMs });
    if (result.timedOut) return { ok: false, version, exitCode: null, hits: [], reason: '扫密钥超时，没扫完' };
    if (result.error || result.status === null) return { ok: false, version, exitCode: null, hits: [], reason: '扫密钥的工具（gitleaks）没跑起来' };
    if (result.status === 0) return { ok: true, version, exitCode: 0 };
    if (result.status !== 1) return { ok: false, version, exitCode: result.status, hits: [], reason: `扫密钥出错（退出码 ${result.status}），没扫完` };
    let hits: SecretHit[];
    try {
      const rows = JSON.parse(readFileSync(report, 'utf8')) as { File?: unknown; StartLine?: unknown; RuleID?: unknown }[];
      if (!Array.isArray(rows)) throw new Error('报告格式不对');
      // 文件名、规则名也过一遍脱敏；报告里的命中原文 gitleaks 已经替换成 REDACTED，这里根本不读。
      hits = rows.map(row => ({ file: redact(String(row.File ?? '未知文件')).text, line: typeof row.StartLine === 'number' ? row.StartLine : null, rule: redact(String(row.RuleID ?? '未知规则')).text }));
    } catch { return { ok: false, version, exitCode: 1, hits: [], reason: '扫到了疑似密钥，但报告读不出' }; }
    return { ok: false, version, exitCode: 1, hits, reason: `扫到疑似密钥：${describeHits(hits)}` };
  } finally {
    // Windows 上刚杀掉的进程还占着它一会儿；删不掉抛出去会盖住扫出来的结果。
    rmSync(scratch, { recursive: true, force: true, maxRetries: 10 });
  }
}

export function describeHits(hits: SecretHit[]): string {
  if (!hits.length) return '位置没读出';
  const seen = [...new Set(hits.map(h => `${h.file}${h.line === null ? '' : `:${h.line}`}（${h.rule}）`))];
  return seen.length > 5 ? `${seen.slice(0, 5).join('、')} 等 ${seen.length} 处` : seen.join('、');
}
