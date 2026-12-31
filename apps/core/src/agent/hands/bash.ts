import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { classifyCommandActions, evaluateCommand, pushDirs } from '../../policy/pdp.ts';
import { DEFAULT_PERMISSION_POLICY } from '@yuan/shared';
import { describeHits, scanCommits } from '../../ops/secret-scan.ts';
import { WORKER_ENV_KEYS } from '../../workers/env.ts';
import { platform } from '../../platform/index.ts';
import { git } from '../../workers/worktree.ts';
import { NotRun, type ToolEnv, type YuanTool } from '../types.ts';
import { createBash } from './pi-files.ts';
import { runDirect, runSandboxed } from './sandbox.ts';

const TIMEOUT_MS = 120_000;
// 手的环境：和工人同一张白名单，但不带工人的登录目录；HOME 保留，git、npm 才找得到各自的配置。
const DROP = new Set(['CODEX_HOME', 'CLAUDE_CONFIG_DIR']);

const DESCRIPTION = '在主人的电脑上跑一条 shell 命令，回 stdout 和 stderr（太长只留最后一段）。默认在元的工作区跑，做交来的活时在那件活的目录里跑，别处先 cd 或给绝对路径；timeout 是秒。'
  + '看文件夹、跑现成的命令、git init、提交已有改动、建 GitHub 仓库、移动改名、装依赖这类操作直接用它做，不用派工；写或改代码、文档这类有对错的产出再小也派。'
  + '往外推、合并、发布、部署、对外发评论这几类命令会被拦下；只有主人这次明说要做时，才把他那句原话一字不差地填进 asked 再跑，他没说就别填、先问他。建 GitHub 仓库默认私有，他说公开才公开。'
  + (platform.info.os === 'windows' ? platform.shell.bashNote : '');

const ASK = '这条命令要往外推。主人这次明说要做的话，把他那句原话原样填进 asked 再跑；他没说就先问他。';
const NOT_FOUND = 'asked 里这句在主人这件事说过的话里找不到。照他的原话一字不差地抄；他没这么说就先问他。原话不到 4 个字（比如「推吧」）也不算点头，照抄没用，请他说完整要做什么。';

export function bashSandbox(env: ToolEnv) {
  const tmp = join(env.dataDir, 'run/hands-tmp');
  mkdirSync(tmp, { recursive: true });
  const handsEnv: NodeJS.ProcessEnv = {};
  for (const k of WORKER_ENV_KEYS) if (!DROP.has(k) && env.env[k] !== undefined) handsEnv[k] = env.env[k];
  handsEnv.TMPDIR = tmp; // Windows 上别把 TEMP 也换掉：bash 的 /tmp 跟着 TEMP 走，读文件的工具认的是系统那个。
  // 沙盒里读不到家目录的 git 配置。放开档照常用 Banz 的 git 配置和 ssh agent：提交要署名，推送要凭据。
  if (env.sandbox) handsEnv.GIT_CONFIG_GLOBAL = '/dev/null';
  else if (process.env.SSH_AUTH_SOCK) handsEnv.SSH_AUTH_SOCK = process.env.SSH_AUTH_SOCK;
  return {
    cwd: env.hands.workspace,
    read: [...env.hands.read, tmp],
    write: [...env.hands.write, tmp],
    denyRead: env.hands.denyRead,
    env: handsEnv,
  };
}

// 和 core 推送前一样扫密钥（ops/push.ts）：扫每个要推的仓库里还没上远端的提交；扫不了就不推。
async function scanBeforePush(dirs: string[] | null): Promise<void> {
  if (!dirs) throw new NotRun('推之前要扫密钥，没认出这条命令在哪个仓库推。先 cd 到仓库，再单独跑推送那条命令。');
  for (const dir of dirs) {
    let top: string;
    try { top = git(dir, ['rev-parse', '--show-toplevel']); } catch { throw new NotRun(`推之前要扫密钥，${dir} 不是 git 仓库，没推。`); }
    const scan = await scanCommits({ worktree: top, logOpts: 'HEAD --branches --not --remotes' });
    if (!scan.ok) throw new NotRun(scan.hits.length ? `扫到疑似密钥，没推：${describeHits(scan.hits)}` : `${scan.reason}，没推。`);
  }
}

export function bashTool(env: ToolEnv): YuanTool {
  const box = bashSandbox(env);
  // 真跑命令才加载：提前加载会把头一句回复卡住。
  const inner = async () => createBash(box.cwd, {
    exposeSessionEnvironment: false,
    operations: {
      async exec(command, cwd, { onData, signal, timeout }) {
        const spec = { ...box, command, cwd, signal: signal ? AbortSignal.any([signal, env.turn.signal]) : env.turn.signal, timeoutMs: timeout ? timeout * 1000 : TIMEOUT_MS, onData };
        return env.sandbox ? runSandboxed(spec) : runDirect(spec);
      },
    },
  });
  return {
    name: 'bash',
    label: 'bash',
    constrainedSampling: { type: 'json_schema', strict: 'prefer' },
    description: DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '要跑的命令' },
        timeout: { type: 'number', description: `最多跑几秒，不写按 ${TIMEOUT_MS / 1000}；到点命令被杀，已有的输出照样交回` },
        asked: { type: 'string', description: '主人这次明说要推送、合并、发布、部署时他那句原话，一字不差；他没说就不填' },
      },
      required: ['command'],
      additionalProperties: false,
    },
    // 往外发的写法认不全（curl、osascript、自己的脚本），所以只认得出只读的才算。
    repeatable: (args) => classifyCommandActions((args as { command: string }).command, { cwd: box.cwd, home: env.hands.home }).every((a) => a === 'read_cmd'),
    async execute(id: string, params: { command: string; timeout?: number; asked?: string }, signal?: AbortSignal, onUpdate?: Parameters<YuanTool['execute']>[3]) {
      const { command, asked } = params;
      const verdict = evaluateCommand(command, env.policy, { cwd: box.cwd, home: env.hands.home });
      if (verdict.effect === 'deny') {
        if (verdict.action === 'credentials') throw new NotRun('碰凭据的命令元不跑，凭据只有主人自己处理。');
        throw new NotRun(`权限策略禁止执行：${verdict.reason}。`);
      }
      const dirs = verdict.actions.includes('push') ? pushDirs(command, box.cwd, env.hands.home) : [];
      // 主人点头了也扫不了，所以赶在问他之前说。
      if (dirs === 'remote') throw new NotRun(`这是在别的电脑上推，推之前没法扫密钥，没推。把那边的提交取回${platform.info.computer}，再从这里推。`);
      if (verdict.effect === 'ask') {
        const rules = (env.policy ?? DEFAULT_PERMISSION_POLICY).rules;
        const floorAsk = verdict.actions.some((a) => ['push', 'merge', 'publish', 'deploy', 'external_send'].includes(a) && rules[a] === 'ask');
        const interactiveAsk = verdict.actions.some((a) => ['delete', 'privilege', 'write_cmd', 'read_cmd'].includes(a) && rules[a] === 'ask');
        if (floorAsk) {
          if (!asked) throw new NotRun(ASK);
          if (!env.ownerAsked?.(asked)) throw new NotRun(NOT_FOUND);
        }
        if (interactiveAsk) {
          if (!env.approve) throw new NotRun(`需要主人批准后才能执行：${verdict.reason}。`);
          const answer = await env.approve({
            brain: env.config.agent.name || '元',
            channel: env.turn.conv ?? env.turn.via,
            turnId: env.turn.turnId,
            tool: 'Bash',
            detail: command,
          }, signal ?? env.turn.signal);
          if (!answer.allow) throw new NotRun(answer.reason || '主人拒绝了这条命令。');
        }
      }
      await scanBeforePush(dirs);
      return (await inner()).execute(id, params, signal, onUpdate);
    },
  } as YuanTool;
}
