import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { WorkerSafetyError } from './acp-adapter.ts';
import { git } from './worktree.ts';
import type { Hands } from '../agent/types.ts';
export type WorkerIdentity = { name: string; email: string };
const testTicketTmpRoot = (): string | undefined => (process.env.VITEST ? process.env.YUAN_TEST_TICKET_TMP_ROOT || undefined : undefined);
export function ticketTmpPath(ticketId: string): string {
  if (!/^[-a-z0-9_]+$/.test(ticketId.slice(-8).toLowerCase())) throw new WorkerSafetyError('票号不能构成安全 TMPDIR');
  // 第27条①：工人沙盒里跑元的测试时写不了别的 /tmp/yuan-*，测试改落本票 TMPDIR。只认 vitest，产品路径不受环境变量影响。
  return `${testTicketTmpRoot() ?? '/tmp'}/yuan-${ticketId.slice(-8).toLowerCase()}`;
}
/** 这张票要上传的文件放这里的副本，给自带的浏览器读；票结束时和 TMPDIR 一起清。 */
export const uploadsDir = (dataDir: string, ticketId: string): string => join(dataDir, 'run', 'browser', 'uploads', ticketId);
export function removeTicketTmp(ticketId: string): void {
  const path = ticketTmpPath(ticketId);
  let stat;
  try { stat = lstatSync(path); }
  catch (error) { if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return; throw error; }
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.()) throw new WorkerSafetyError('TMPDIR 必须是当前用户的真目录');
  rmSync(path, { recursive: true, force: true });
}
// Claude Code 看到这一行已生效就不再自己写（2.1.317 实测）；工人 Bash 靠 denyWrite 只读，主进程不进沙盒，靠 444。
export const CC_WRITES_IGNORE = '**/.claude/.cc-writes/\n';
export const workerGitIgnore = (tmp: string) => join(tmp,'xdg-config/git/ignore');
function sealWorkerGitIgnore(tmp: string): void {
  const realDir = (dir: string) => { const st = lstatSync(dir); if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== process.getuid?.()) throw new WorkerSafetyError('本票 git 配置目录必须是当前用户的真目录'); };
  const file = workerGitIgnore(tmp); const gitDir = dirname(file);
  realDir(dirname(gitDir)); // 先验上级，mkdir 才不会顺着软链建到票外。
  mkdirSync(gitDir, { recursive: true, mode: 0o700 }); realDir(gitDir);
  let st; try { st = lstatSync(file); } catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error; }
  if (st?.isFile() && st.uid === process.getuid?.() && st.nlink === 1 && (st.mode & 0o7777) === 0o444 && readFileSync(file,'utf8') === CC_WRITES_IGNORE) return;
  if (st) rmSync(file); // 不递归：同名目录会抛错，走拒绝开工。
  writeFileSync(file, CC_WRITES_IGNORE, { flag: 'wx', mode: 0o444 });
}
export function prepareTicketTmp(ticketId: string): string {
  const path = ticketTmpPath(ticketId);
  try {
    try { mkdirSync(path, { mode: 0o700 }); }
    catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error; }
    const stat = lstatSync(path);
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.() || (stat.mode & 0o7777) !== 0o700) throw new WorkerSafetyError('TMPDIR 必须是当前用户的真目录且 mode 恰好 700');
    const tmp = realpathSync(path);
    // CC 在 <TMPDIR>/claude-<uid> 超过 44 字节时静默回退到 /tmp/claude-<uid>，所以拒绝开工。
    // 第27条①：嵌在工人票目录里的测试路径必然更长，这些测试不起真 CC，不查。
    if (testTicketTmpRoot() === undefined && Buffer.byteLength(join(tmp, `claude-${process.getuid?.()}`)) > 44) throw new WorkerSafetyError('TMPDIR 太长，Claude Code 会静默回退');
    for (const sub of ['xdg-config','xdg-cache','xdg-data','xdg-state','pip-cache']) mkdirSync(join(tmp,sub), { recursive: true, mode: 0o700 });
    sealWorkerGitIgnore(tmp);
    return tmp;
  } catch (error) { if (error instanceof WorkerSafetyError) throw error; throw new WorkerSafetyError('无法准备本票 TMPDIR', { cause: error }); }
}
function nodeHeadersPrefix(): string | undefined {
  const prefix = dirname(dirname(realpathSync(process.execPath)));
  return existsSync(join(prefix,'include/node/node.h')) ? prefix : undefined;
}
/** sharedHome：放开档传主人的 home，依赖用本机现成的，不用每张票从零下载。 */
export function workerEnvironment(tmp: string, identity: WorkerIdentity, sharedHome?: string): Record<string,string> {
  const x = (s: string) => join(tmp,s); const nodedir = nodeHeadersPrefix();
  // pnpm 的仓库要写两遍：10 和更早认 npm_config_，11 起只认 pnpm_config_，漏了就落回票里，主人之后自己装依赖会报 ERR_PNPM_UNEXPECTED_STORE。
  // 要写明路径，不能只是不设：XDG_DATA_HOME、XDG_CACHE_HOME 也指在票目录，不设的话默认值又落回票里。
  const store = sharedHome === undefined ? x('pnpm-store') : join(sharedHome,'Library/pnpm/store'); const corepack = sharedHome === undefined ? x('corepack') : join(sharedHome,'.cache/node/corepack');
  return {
    TMPDIR: tmp, CLAUDE_CODE_TMPDIR: tmp,
    GIT_AUTHOR_NAME: identity.name, GIT_AUTHOR_EMAIL: identity.email, GIT_COMMITTER_NAME: identity.name, GIT_COMMITTER_EMAIL: identity.email,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'gc.auto', GIT_CONFIG_VALUE_0: '0',
    XDG_CONFIG_HOME: x('xdg-config'), XDG_CACHE_HOME: x('xdg-cache'), XDG_DATA_HOME: x('xdg-data'), XDG_STATE_HOME: x('xdg-state'),
    COREPACK_HOME: corepack, PNPM_HOME: x('pnpm-home'), npm_config_cache: x('npm-cache'), npm_config_store_dir: store, pnpm_config_store_dir: store, npm_config_userconfig: x('npmrc'),
    PIP_CACHE_DIR: x('pip-cache'), PIP_CONFIG_FILE: '/dev/null', PIP_USE_DEPRECATED: 'legacy-certs', npm_config_devdir: x('node-gyp'),
    ...(nodedir !== undefined && { npm_config_nodedir: nodedir }),
  };
}
export function gitLayout(repo: string, worktree: string): { common: string; admin: string } {
  try {
    const common = realpathSync(git(repo,['rev-parse','--path-format=absolute','--git-common-dir']));
    const pointer = readFileSync(join(worktree,'.git'),'utf8').trim();
    if (!pointer.startsWith('gitdir: ')) throw new Error('worktree .git 不是 gitdir 指针');
    const admin = realpathSync(resolve(worktree,pointer.slice(8)));
    if (dirname(admin) !== join(common,'worktrees') || realpathSync(resolve(admin,readFileSync(join(admin,'gitdir'),'utf8').trim())) !== realpathSync(join(worktree,'.git'))) throw new Error('worktree 元数据或 backlink 不匹配');
    return { common, admin };
  } catch (error) { throw new WorkerSafetyError('worktree git 布局安全核验失败', { cause: error }); }
}
// 按文件放行只读。名字里带 * ? [ ] 的，沙盒会当通配符匹配到旁边的文件：srt 认 { literal }（这就是一个路径名）；
// Claude Code 的沙盒设置只收字符串，这种就不放进去，它用 Read 工具读（权限回调按真实路径放行）。
export function allowReadFiles(config: ReturnType<typeof buildSandboxConfig>, files: string[], literal: boolean): void {
  const allowRead = config.filesystem.allowRead as (string | { path: string; literal: true })[];
  for (const path of files) {
    if (!/[*?[\]]/.test(path)) allowRead.push(path);
    else if (literal) allowRead.push({ path, literal: true });
  }
}
export function buildSandboxConfig(input: { home: string; dataDir: string; worktree: string; tmp: string; branch: string; common: string; admin: string; refs: string[]; otherWorktrees: string[] }) {
  const { home, dataDir, worktree, tmp, branch, common, admin, refs, otherWorktrees } = input; const c = (s: string) => join(common,s);
  return {
    enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: false, allowUnsandboxedCommands: false, excludedCommands: [],
    network: { allowedDomains: ['registry.npmjs.org','pypi.org','files.pythonhosted.org'], strictAllowlist: true, allowLocalBinding: false },
    filesystem: {
      denyRead: [home,'/tmp','/private/tmp','/private/var/folders','/Volumes','/Library/Keychains',dataDir,join(home,'yuan-eval/heldout')],
      allowRead: [worktree,tmp,c('objects'),c('refs'),c('packed-refs'),c('HEAD'),c('config'),c('info'),c('logs'),admin],
      allowWrite: [worktree,tmp],
      denyWrite: ['/tmp/claude','/private/tmp/claude',workerGitIgnore(tmp),...refs.filter((r) => r !== `refs/heads/${branch}`).flatMap((r) => [c(r),`${c(r)}.lock`]),c('refs/tags'),c('packed-refs'),c('packed-refs.lock'),c('packed-refs.new'),c('HEAD'),c('HEAD.lock'),join(admin,'gitdir'),join(admin,'commondir'),join(admin,'config.worktree'),...otherWorktrees.map((d) => c(`worktrees/${d}`))],
    },
  };
}
// 没仓库的任务：读写范围跟元自己的手同一份来源。网络放开只对 Claude Code 有效，它会把没列出的域名经 ACP 问回来；
// srt 命令行（Codex）没有询问回调，未列域名一律拒，所以 Codex 仍是包仓库那三个。
export function buildPlainSandboxConfig(input: { hands: Hands; taskDir: string; tmp: string; openNetwork: boolean }): ReturnType<typeof buildSandboxConfig> {
  const { hands, taskDir, tmp, openNetwork } = input;
  return {
    enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: false, allowUnsandboxedCommands: false, excludedCommands: [],
    network: { allowedDomains: openNetwork ? [] : ['registry.npmjs.org','pypi.org','files.pythonhosted.org'], strictAllowlist: !openNetwork, allowLocalBinding: false },
    filesystem: {
      denyRead: [...hands.denyRead,'/tmp','/private/tmp','/private/var/folders'],
      allowRead: [...hands.read,taskDir,tmp],
      allowWrite: [taskDir,tmp],
      denyWrite: ['/tmp/claude','/private/tmp/claude',workerGitIgnore(tmp)],
    },
  };
}
export function resolveSandbox(input: { repo: string; home: string; dataDir: string; worktree: string; tmp: string; branch: string }) {
  try {
    const layout = gitLayout(input.repo,input.worktree);
    const refs = git(input.repo,['for-each-ref','--format=%(refname)','refs/heads'], Number.MAX_SAFE_INTEGER).split('\n').filter(Boolean);
    const otherWorktrees = readdirSync(join(layout.common,'worktrees')).filter((d) => d !== basename(layout.admin));
    return buildSandboxConfig({ ...input, ...layout, refs, otherWorktrees });
  } catch (error) { if (error instanceof WorkerSafetyError) throw error; throw new WorkerSafetyError('无法解析沙盒规则，拒绝开工', { cause: error }); }
}
export function srtSettings(config: ReturnType<typeof buildSandboxConfig>) {
  return { network: { deniedDomains: [], ...config.network }, filesystem: config.filesystem };
}
