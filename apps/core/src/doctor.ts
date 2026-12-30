import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { loadWorkers } from './workers/registry.ts';
import { CODEX_ACP_VERSION, CODEX_CLI_VERSION, CODEX_HOME_DIR, codexInstall, codexLoggedIn, srtCli } from './workers/codex.ts';
import { yuanCommand } from './command.ts';
import { ConfigError, loadConfig, MODEL_TIERS } from './config.ts';
import { BUNDLED_CLI, plistFile } from './launchd.ts';
import type { Config } from './config.ts';
import { lastBackupAt } from './ops/backup.ts';
import { PROBE_ENV_KEYS } from './workers/env.ts';

export type CheckResult = { name: string; level: 'ok' | 'warn' | 'fail'; detail: string; hint?: string };
export type CommandResult = { status: number | null; stdout: string; stderr?: string; timedOut?: boolean };
export type RunCommand = (command: string, args: string[], env: NodeJS.ProcessEnv) => CommandResult;

export function buildProbeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const name of PROBE_ENV_KEYS) {
    if (env[name] !== undefined) result[name] = env[name];
  }
  return result;
}

export const runCommand: RunCommand = (command, args, env) => {
  const result = spawnSync(command, args, {
    env: buildProbeEnv(env), encoding: 'utf8', timeout: 5000, shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    timedOut: result.error !== undefined && 'code' in result.error && result.error.code === 'ETIMEDOUT',
  };
};

// 装在 app 里的那份，那台机器上没有 yuan 这个命令，给整条能跑的。
const yuan = (dataDir: string, args: string) => BUNDLED_CLI ? yuanCommand(dataDir, args) : `yuan ${args}`;

function atLeast(actual: number[], minimum: number[]): boolean {
  for (let index = 0; index < minimum.length; index++) {
    const current = actual[index] ?? 0;
    const required = minimum[index] ?? 0;
    if (current !== required) return current > required;
  }
  return true;
}

export function doctor({ nodeVersion, env, runCommand: run, dataDir, now = new Date() }: {
  nodeVersion: string;
  env: NodeJS.ProcessEnv;
  runCommand: RunCommand;
  dataDir: string;
  now?: Date;
}): { results: CheckResult[]; exitCode: 0 | 1 } {
  const results: CheckResult[] = [];
  const probeEnv = buildProbeEnv(env);
  const nodeParts = /^(\d+)\.(\d+)\.(\d+)$/.exec(nodeVersion);
  const nodeOk = nodeParts !== null && atLeast(nodeParts.slice(1).map(Number), [22, 19, 0]);
  results.push({ name: 'Node.js', level: nodeOk ? 'ok' : 'fail', detail: nodeOk ? '版本满足 >=22.19.0' : '需要 Node.js >=22.19.0' });

  const git = run('git', ['--version'], probeEnv);
  const gitVersion = git.status === 0 && !git.timedOut
    ? /\bgit version (\d+)\.(\d+)(?:\.(\d+))?(?=\s|$|[.-])/.exec(git.stdout) : null;
  const gitOk = gitVersion !== null && atLeast(gitVersion.slice(1).map((n) => Number(n ?? 0)), [2, 5, 0]);
  results.push({
    name: 'git', level: gitOk ? 'ok' : 'fail',
    detail: gitOk ? '版本满足 >=2.5' : git.timedOut ? '命令超时，版本未知'
      : git.status !== 0 ? 'git 缺失或无法运行' : gitVersion ? 'git 版本低于 2.5' : '无法解析 git 版本',
    ...(!gitOk && { hint: '在终端里运行 xcode-select --install，装上系统的命令行工具；没有 git 元记不住东西，也派不了活' }),
  });

  const rg = run('rg', ['--version'], probeEnv);
  const rgOk = rg.status === 0 && !rg.timedOut;
  // 只有「忘掉」用它找原话在哪；没有它「忘掉」当场报错停下，不会漏删，别的都照常，所以只告警。
  results.push({ name: 'ripgrep', level: rgOk ? 'ok' : 'warn',
    detail: rgOk ? '可用' : rg.timedOut ? '命令超时，状态未知' : 'ripgrep（rg）缺失或无法运行，「忘掉」会用不了（报错停下，什么都不删）',
    ...(!rgOk && { hint: '请安装 ripgrep（brew install ripgrep）' }),
  });

  // 推送前扫密钥要用 gitleaks（ADR-040）；缺了只是推不了代码，别的照常。
  const leaks = run('gitleaks', ['version'], probeEnv);
  const leaksVersion = leaks.status === 0 && !leaks.timedOut ? /\d+\.\d+\.\d+/.exec(leaks.stdout)?.[0] ?? null : null;
  results.push({ name: 'gitleaks', level: leaksVersion ? 'ok' : 'warn',
    detail: leaksVersion ? `版本 ${leaksVersion}` : leaks.timedOut ? '命令超时，状态未知' : leaks.status === 0 ? '无法解析 gitleaks 版本' : 'gitleaks 缺失或无法运行，推送代码会一律失败',
    ...(!leaksVersion && { hint: '请安装 gitleaks（brew install gitleaks）' }),
  });

  const initHint = BUNDLED_CLI ? `请运行 ${yuanCommand(dataDir, 'init')}` : `请运行 yuan init --data-dir ${JSON.stringify(dataDir)}`;
  const dataProblems: string[] = [];
  try {
    if (!statSync(dataDir).isDirectory()) dataProblems.push(`${dataDir} 不是目录`);
    accessSync(dataDir, constants.W_OK);
  } catch {
    dataProblems.push(`${dataDir} 不存在或不可写`);
  }
  for (const name of dataProblems.length ? [] : ['archive', 'memory', 'worktrees', 'backups', 'logs', 'run']) {
    const path = join(dataDir, name);
    try {
      if (!statSync(path).isDirectory()) dataProblems.push(`${path} 不是目录`);
    } catch {
      dataProblems.push(`${path} 目录缺失或无法读取`);
    }
  }
  results.push({ name: '数据目录', level: dataProblems.length ? 'fail' : 'ok',
    detail: dataProblems.length ? dataProblems.join('；') : `${dataDir} 可写，六个子目录齐全`,
    ...(dataProblems.length > 0 && { hint: initHint }),
  });

  const configDir = join(dataDir, 'config');
  const configPath = join(configDir, 'yuan.yaml');
  let config: Config | undefined;
  try {
    config = loadConfig(configPath);
    results.push({ name: '配置', level: 'ok', detail: `${configPath} 合法` });
  } catch (error) {
    results.push({ name: '配置', level: 'fail',
      detail: error instanceof ConfigError ? error.message : `${configPath}：无法检查配置`,
      hint: existsSync(configPath) ? '按上面的字段手动修改配置文件（init 不会覆盖已有文件）' : initHint,
    });
  }
  if (config) {
    const soulPath = join(dataDir, 'soul/SOUL.md');
    const soulExists = existsSync(soulPath);
    results.push({ name: 'soul', level: 'ok', detail: soulExists ? `用你改过的 ${soulPath}` : '跟出厂的走' });
  }

  const filterRepo = run('git-filter-repo', ['--version'], probeEnv);
  const filterOk = filterRepo.status === 0 && !filterRepo.timedOut;
  results.push({ name: 'git-filter-repo', level: filterOk ? 'ok' : 'warn',
    detail: filterOk ? '可用' : filterRepo.timedOut ? '命令超时，状态未知' : '未安装或无法运行',
    ...(!filterOk && { hint: BUNDLED_CLI ? '在终端里运行 xcode-select --install：它要用命令行工具里的 python3' : 'brew install git-filter-repo' }),
  });

  // 真起一次最小的沙盒，规则用它自带的默认。
  const srt = run(process.execPath, [srtCli(), '-c', 'true'], probeEnv);
  const srtOk = srt.status === 0 && !srt.timedOut;
  results.push({ name: '沙盒', level: srtOk ? 'ok' : 'warn',
    detail: srtOk ? '能起' : srt.timedOut ? '命令超时，状态未知' : `起不来：${srt.stderr?.trim().split('\n').at(-1) || `退出码 ${String(srt.status)}`}`,
    ...(!srtOk && { hint: '开着沙盒时工人开不了工；可以在看板 设置 › 权限 里关掉「只能访问指定文件夹」' }),
  });
  if (config) results.push(portCheck(config.http.port, dataDir, run, probeEnv));

  let workers: { command: string; loginArgs: string[]; loginHint: string }[] = [];
  const workersPath = join(configDir, 'workers.yaml');
  try {
    const registry = loadWorkers(workersPath);
    workers = [{ command: registry.claude, loginArgs: ['auth', 'status'], loginHint: `${registry.claude} auth login` }];
    results.push({ name: '工人配置', level: 'ok', detail: `${workersPath} 合法` });
    // ADR-039：Codex 用锁定的随包版本和单独的登录目录；只看登录文件在不在，不读内容。工人跟着模型页走，这里不知道连没连，照查。
    let installed = false;
    try { codexInstall(); installed = true; } catch { /* 下面报 */ }
    results.push({ name: 'Codex 工人', level: installed ? 'ok' : 'warn',
      detail: installed ? `锁定版本可用（适配器 ${CODEX_ACP_VERSION}，codex ${CODEX_CLI_VERSION}）` : '找不到锁定版本的 Codex 工人',
      ...(!installed && { hint: BUNDLED_CLI ? '重新下载一份元，这份包不全' : '在代码仓库根目录运行 pnpm install' }),
    });
    const home = env.HOME;
    const loggedIn = home ? codexLoggedIn(home) : false;
    results.push({ name: 'Codex 工人登录', level: loggedIn ? 'ok' : 'warn',
      detail: loggedIn ? `已登录（~/${CODEX_HOME_DIR}）` : home ? `~/${CODEX_HOME_DIR} 里没有登录记录` : '缺少 HOME，无法判断登录状态',
      ...(!loggedIn && { hint: '在看板 设置 › 模型 里登录 Codex' }),
    });
  } catch (error) {
    results.push({ name: '工人配置', level: 'fail', detail: error instanceof ConfigError ? error.message : '无法检查 workers.yaml', hint: existsSync(workersPath) ? '请手动修改工人配置' : initHint });
  }
  for (const worker of workers) {
    const cli = run(worker.command, ['--version'], probeEnv);
    const cliOk = cli.status === 0 && !cli.timedOut;
    results.push({ name: worker.command, level: cliOk ? 'ok' : 'warn',
      detail: cliOk ? 'CLI 可用' : cli.timedOut ? '命令超时，状态未知' : 'CLI 未安装或无法运行',
      ...(!cliOk && { hint: `请安装并登录 ${worker.command} CLI` }),
    });
    if (!cliOk) continue;
    const login = run(worker.command, worker.loginArgs, probeEnv);
    let loggedIn = false;
    let detail = '未登录或无法判断登录状态';
    if (login.timedOut || login.status === null) {
      detail = '登录状态未知，无法判断（命令超时或无法运行）';

    } else if (login.status === 0) {
      try {
        const value: unknown = JSON.parse(login.stdout);
        if (value !== null && typeof value === 'object' && 'loggedIn' in value && typeof value.loggedIn === 'boolean'
          && (!('authMethod' in value) || value.authMethod === null || typeof value.authMethod === 'string')) {
          loggedIn = value.loggedIn;
          const method = 'authMethod' in value && typeof value.authMethod === 'string' ? value.authMethod : undefined;
          detail = loggedIn ? `已登录${method ? `（authMethod: ${method}）` : ''}` : '未登录';
        } else {
          detail = '无法判断登录状态（返回 JSON 字段无效）';
        }
      } catch {
        detail = '无法判断登录状态（返回内容不是有效 JSON）';
      }
    }
    results.push({ name: `${worker.command} 登录`, level: loggedIn ? 'ok' : 'warn', detail,
      ...(!loggedIn && { hint: worker.loginHint }),
    });
  }

  const residual = env.ANTHROPIC_API_KEY !== undefined;
  results.push({ name: 'ANTHROPIC_API_KEY', level: residual ? 'warn' : 'ok',
    detail: residual ? '环境中存在 ANTHROPIC_API_KEY，请移除残留变量' : '未发现残留变量',
  });
  if (config?.agent.persona !== undefined) {
    results.push({ name: 'persona', level: 'warn', detail: '已废弃：人设改读 soul/SOUL.md，agent.persona 不生效', hint: '从 yuan.yaml 的 agent 段删掉 persona' });
  }
  if (config?.memory.consolidate_cron !== undefined) {
    results.push({ name: 'consolidate_cron', level: 'warn', detail: '已废弃：整理改为闲置触发（D64），此项不生效', hint: '从 yuan.yaml 的 memory 段删掉 consolidate_cron' });
  }
  if (config) {
    const missing = MODEL_TIERS.filter((tier) => config.models[tier] === null);
    results.push({ name: '模型配置', level: missing.length ? 'warn' : 'ok',
      detail: missing.length ? `尚未配置：${missing.join('、')}` : '三档均已配置',
    });
    const referenced = new Set(MODEL_TIERS.flatMap((tier) => config.models[tier]?.provider ?? []));
    if (referenced.size) {
      const problems: string[] = [];
      for (const name of referenced) {
        const provider = config.providers[name];
        if (!provider) continue;
        const key = provider.key;
        if (key.source === 'env') {
          if (!env[key.name]?.trim()) problems.push(`模型 key 缺失：${name}（${key.name}）`);
        } else {
          const result = run('security', ['find-generic-password', '-s', key.service, '-a', key.account, '-w'], probeEnv);
          if (result.timedOut) problems.push(`模型 key 状态未知：${name}（${key.service}/${key.account}），命令超时`);
          else if (result.status !== 0 || !result.stdout.trim()) problems.push(`模型 key 缺失：${name}（${key.service}/${key.account}）`);
        }
      }
      results.push({ name: '模型 key', level: problems.length ? 'warn' : 'ok', detail: problems.length ? problems.join('；') : '引用的模型 key 均可用' });
    }
  }
  if (env.HOME) results.push(launchdCheck(plistFile(env.HOME), dataDir, run, probeEnv));
  results.push(backupCheck(dataDir, now));
  return { results, exitCode: results.some((r) => r.level === 'fail') ? 1 : 0 };
}

/** 端口空着，或占着它的就是这份数据的元。 */
function portCheck(port: number, dataDir: string, run: RunCommand, probeEnv: NodeJS.ProcessEnv): CheckResult {
  const name = '端口';
  // -Fpc 一行一个字段：p 是进程号，c 是程序名。没人占时 lsof 以 1 退出、什么都不印。
  const r = run('/usr/sbin/lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fpc'], probeEnv);
  if (r.timedOut || r.status === null) return { name, level: 'warn', detail: `查不了 ${port} 有没有被占`, hint: `在终端里跑 lsof -nP -iTCP:${port} -sTCP:LISTEN 看一眼` };
  const pid = /^p(\d+)$/m.exec(r.stdout)?.[1];
  if (!pid) return { name, level: 'ok', detail: `${port} 空着` };
  const lock = join(dataDir, 'run/core.lock');
  if (existsSync(lock) && readFileSync(lock, 'utf8').trim() === pid) return { name, level: 'ok', detail: `${port} 上是正在跑的元` };
  return { name, level: 'fail', detail: `${port} 被别的程序占着：${/^c(.+)$/m.exec(r.stdout)?.[1] ?? '不认识的程序'}（进程 ${pid}）`,
    hint: `退掉它，或把 ${join(dataDir, 'config/yuan.yaml')} 里 http 的 port 换一个` };
}

const runnable = (file: unknown): boolean => {
  if (typeof file !== 'string' || !file.startsWith('/')) return false;
  try { accessSync(file, constants.X_OK); return statSync(file).isFile(); } catch { return false; }
};
const AUTOSTART_REDO = '在看板 设置 › 通用 里把「开机时自动启动」关掉再打开';
// SPEC §5.8：装了开机自启时，核对 plist 里的 node、入口、PATH 里的 rg 和 git 还在；没装只告警。
function launchdCheck(file: string, dataDir: string, run: RunCommand, probeEnv: NodeJS.ProcessEnv): CheckResult {
  const name = '开机自启';
  if (!existsSync(file)) return { name, level: 'warn', detail: `没有安装（${file}）`, hint: '在看板 设置 › 通用 里打开「开机时自动启动」' };
  const parsed = run('plutil', ['-convert', 'json', '-o', '-', file], probeEnv);
  let plist: { ProgramArguments?: unknown; EnvironmentVariables?: { PATH?: unknown } };
  try {
    if (parsed.timedOut || parsed.status !== 0) throw new Error('unreadable');
    plist = JSON.parse(parsed.stdout) as typeof plist;
  } catch { return { name, level: 'fail', detail: `${file} 无法解析`, hint: AUTOSTART_REDO }; }
  const args = Array.isArray(plist.ProgramArguments) ? plist.ProgramArguments as unknown[] : [];
  const problems: string[] = [];
  if (!runnable(args[0])) problems.push(`node 不存在或不可执行：${String(args[0] ?? '未写')}`);
  if (typeof args[1] !== 'string' || !existsSync(args[1])) problems.push(`入口文件不存在：${String(args[1] ?? '未写')}`);
  const path = typeof plist.EnvironmentVariables?.PATH === 'string' ? plist.EnvironmentVariables.PATH.split(':') : [];
  const missing = ['git', 'rg'].filter(tool => !path.some(dir => runnable(join(dir, tool))));
  if (missing.includes('git')) problems.push('plist 的 PATH 里找不到 git');
  if (problems.length) return { name, level: 'fail', detail: problems.join('；'), hint: AUTOSTART_REDO };
  if (missing.length) return { name, level: 'warn', detail: 'plist 的 PATH 里找不到 rg，自启的元用不了「忘掉」', hint: AUTOSTART_REDO };
  const dirAt = args.indexOf('--data-dir');
  const plistData = dirAt >= 0 && typeof args[dirAt + 1] === 'string' ? resolve(args[dirAt + 1] as string) : undefined;
  if (plistData !== resolve(dataDir)) return { name, level: 'warn', detail: `已安装，但它用的数据目录是 ${plistData ?? '默认目录'}，和这次检查的 ${dataDir} 不同` };
  return { name, level: 'ok', detail: `已安装，node、入口、rg、git 都在（${file}）` };
}

// SPEC §5.8：报告最近一次备份时间；没有备份或超过 3 天告警（备份和数据在同一块盘，不承诺外部备份）。
export function backupCheck(dataDir: string, now: Date): CheckResult {
  const name = '备份';
  let last: Date | null;
  try { last = lastBackupAt(dataDir); } catch { return { name, level: 'warn', detail: '读不到 backups 目录，无法确认最近一次备份', hint: '检查数据目录权限' }; }
  if (!last || !Number.isFinite(last.getTime())) return { name, level: 'warn', detail: '还没有备份', hint: `运行 ${yuan(dataDir, 'backup')}` };
  const days = (now.getTime() - last.getTime()) / 86_400_000;
  const at = last.toISOString().replace('T', ' ').slice(0, 16);
  if (days > 3) return { name, level: 'warn', detail: `最近一次备份在 ${at}（UTC），已超过 3 天`, hint: `运行 ${yuan(dataDir, 'backup')}，或确认元平时在跑` };
  return { name, level: 'ok', detail: `最近一次备份在 ${at}（UTC）` };
}
