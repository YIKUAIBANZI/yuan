// 任务内按需提权：工人最后一行 YUAN_ACCESS: {json} 提出要哪一项，这里判它能不能拿去问主人。
// 能问的只有四样：只读一个指定的文件或目录、浏览器加一个精确网站、一个指定的外部工具、命令里用主人的 Claude Code 登录。地板动作和别的密钥不成卡。
import { lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, sep } from 'node:path';
import { LOGIN_APPS, actionLabel, type GrantScope, type GrantTarget, type LoginApp } from '@yuan/shared';
import { z } from 'zod';
import type { McpToolInfo } from '../agent/mcp.ts';
import type { Ledger } from '../ledger/db.ts';
import { platform } from '../platform/index.ts';
import { expandHome, slashed } from '../platform/paths.ts';
import { liveGrants } from '../ledger/task-grants.ts';
import { inside, type WorkerTier } from './permission-policy.ts';
import { holdsPrivateKey, secretPath } from './secret-paths.ts';

const PREFIX = 'YUAN_ACCESS:';
// 同一张票自动退回这么多次还写不对，就按普通结束收尾，不来回空转。
const REFUSALS_MAX = 3;
const DIR_MAX = 2000;
export type AccessAsk = { grant: GrantTarget; scope: GrantScope; why: string };
/** cwd：工人自己的工作目录。worktree 在 core 的数据目录里，但里面是他自己的东西。 */
type Places = { home: string; dataDir: string; cwd?: string | null };

/** 最后一行的申请原文；没有申请、或这张票已经退回太多次，是 null。 */
export function accessLine(ledger: Ledger, ticketId: string, message: string): string | null {
  const line = message.trimEnd().split(/\r?\n/u).at(-1) ?? '';
  if (!line.startsWith(PREFIX)) return null;
  const { n } = ledger.db.prepare("SELECT COUNT(*) AS n FROM steers WHERE ticket_id=? AND op_id LIKE 'task-grant-refused:%'").get(ticketId) as { n: number };
  return n < REFUSALS_MAX ? line.slice(PREFIX.length).trim() : null;
}

class Refused extends Error {}
const no = (why: string): never => { throw new Refused(why); };

function realPath(path: string, places: Places): string {
  const p = path.startsWith('~/') ? expandHome(path, places.home) : path;
  // eslint-disable-next-line no-control-regex
  if (/[*?\u0000-\u001f]/u.test(p)) no('路径里不能有通配符或控制字符，写清楚是哪一个');
  if (!isAbsolute(p)) no('要写绝对路径');
  if (slashed(p).split('/').includes('..')) no('路径里不能有 ..');
  if (!lstatSync(p, { throwIfNoEntry: false })) no(`没有这个文件或目录：${path}`);
  const real = realpathSync(p); const home = realpathSync(places.home); const dataDir = realpathSync(places.dataDir);
  if (inside(real, home) || inside(real, dataDir)) no('范围太大，要写到具体的文件或目录');
  const own = places.cwd && inside(realpathSync(places.cwd), real);
  if (inside(dataDir, real) && !own && !real.startsWith(join(dataDir, 'workspace') + sep)) no('元自己的数据不能申请');
  if (secretPath(p) || secretPath(real)) no('密钥、凭据和别的程序的私有数据不能申请，要用得主人自己来');
  return real;
}
function checkFile(path: string, places: Places): string {
  const real = realPath(path, places);
  if (!statSync(real).isFile()) no(`不是文件：${path}`);
  if (holdsPrivateKey(real)) no('密钥、凭据和别的程序的私有数据不能申请，要用得主人自己来');
  return real;
}
/** 工人要传出去的文件：都能拿去问主人就回真实路径，有一个不能就回原因。复制由 core 做、不受工人沙盒管，所以密钥和元自己的数据在这里挡。 */
export function uploadFiles(paths: unknown[], places: Places): string[] | string {
  try { return paths.map((p) => checkFile(String(p), places)); }
  catch (error) {
    if (error instanceof Refused) return `没有上传：${error.message}`;
    if (error instanceof Error && 'code' in error) return `没有上传：读不到这个文件（${String(error.code)}）`;
    throw error;
  }
}
/** 目录整个给出去，所以里面不能夹着密钥，也不能有软链通到外面。 */
function checkDir(root: string): void {
  let seen = 0;
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (++seen > DIR_MAX) no('目录太大，点名要读的那几个文件或更小的目录');
      if (secretPath(path)) no('目录里有密钥或凭据类文件，点名要读的那几个文件');
      if (entry.isSymbolicLink()) { if (!inside(root, realpathSync(path))) no('目录里有指到外面的软链，点名要读的那几个文件'); }
      else if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && holdsPrivateKey(path)) no('目录里有密钥或凭据类文件，点名要读的那几个文件');
    }
  };
  walk(root);
}
function checkSite(site: string): string {
  const host = site.trim().toLowerCase();
  if (!/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/.test(host)) no('site 要写一个精确的网站域名，比如 kaggle.com：不带 https、路径和通配符，也不能是 IP');
  return host;
}

const askSchema = z.object({ can: z.string(), path: z.string().optional(), tool: z.string().optional(), site: z.string().optional(), files: z.array(z.string()).max(20).optional(), app: z.string().optional(), scope: z.enum(['once', 'ticket']), why: z.string().trim().min(1).max(300) });
const SHAPE = '写成一行 JSON：can（read、tool 或 login）、对应的 path、tool 或 app、scope（once 或 ticket）、why（300 字以内）';

/** 能拿去问主人的，回规范过的那一项；不能的，回给工人看的原因。 */
export function checkAccess(ledger: Ledger, line: string, ctx: Places & { ticketId: string; assignmentId: string; tier: WorkerTier; allow: string[]; catalog: McpToolInfo[] }): AccessAsk | string {
  let raw: unknown;
  try { raw = JSON.parse(line); } catch { return `申请不是合法的 JSON。${SHAPE}`; }
  const parsed = askSchema.safeParse(raw);
  if (!parsed.success) return `申请的格式不对。${SHAPE}`;
  const { can, scope, why } = parsed.data;
  try {
    const grant = can === 'read' ? readTarget(parsed.data.path, ctx) : can === 'tool' ? toolTarget(parsed.data, ctx) : can === 'login' ? loginTarget(parsed.data.app, ctx)
      : no(`「${actionLabel(can)}」不能提前放开，推送、发布、花钱、外发、删除和动用凭据每次都要主人单独点头`);
    if (liveGrants(ledger, ctx.ticketId, ctx.assignmentId).some((g) => g.scope === 'ticket' && covers(g.target, grant))) return '这一项已经放开了，直接用';
    if (refusedByOwner(ledger, ctx.ticketId, grant)) return '主人已经拒绝过这一项，别再申请，按没有它接着做';
    return { grant, scope, why };
  } catch (error) {
    if (error instanceof Refused) return error.message;
    if (error instanceof Error && 'code' in error) return `读不到这个路径（${String(error.code)}）`;
    throw error;
  }
}
function readTarget(path: string | undefined, ctx: Places & { tier: WorkerTier }): GrantTarget {
  if (path === undefined) return no('没写 path');
  if (ctx.tier === 'open') no('这一单读文件不受限，直接读');
  const real = realPath(path, ctx);
  if (!statSync(real).isDirectory()) return { can: 'read', path: checkFile(path, ctx) };
  checkDir(real);
  return { can: 'read', path: real, dir: true };
}
function loginTarget(app: string | undefined, ctx: { tier: WorkerTier }): GrantTarget {
  if (app === undefined || !Object.hasOwn(LOGIN_APPS, app)) return no(`app 只能是 ${Object.keys(LOGIN_APPS).join('、')}，别的登录和密钥要不到`);
  if (ctx.tier !== 'open') no(`这一单的命令在沙盒里跑，读不到${platform.info.vault}，批了也用不上`);
  return { can: 'login', app: app as LoginApp };
}
function toolTarget(ask: { tool?: string; site?: string; files?: string[] }, ctx: Places & { allow: string[]; catalog: McpToolInfo[] }): GrantTarget {
  const tool = ask.tool;
  if (!tool) return no('没写 tool');
  if (tool === 'browser') {
    if (!ctx.catalog.some((t) => t.server === 'browser')) no('浏览器现在没开着');
    const site = checkSite(ask.site ?? '');
    return { can: 'tool', tool, site, ...(ask.files?.length && { files: [...new Set(ask.files.map((f) => checkFile(f, ctx)))] }) };
  }
  if (ask.site !== undefined || ask.files !== undefined) no('site 和 files 只配 browser 用');
  const hit = ctx.catalog.find((t) => `${t.server}.${t.name}` === tool);
  if (!hit) return no('没有这个外部工具，要写成 服务名.工具名，一次一个');
  if (hit.server === 'browser') no('浏览器写 "tool":"browser"，再加 site');
  if (hit.server === 'computer') no('操作电脑限定不了范围，不能在任务中途放开');
  if (hit.gate) no('这个工具会往外发或花钱，不能提前放开，每次都要主人单独点头');
  if (ctx.allow.some((a) => a === hit.server || a === tool)) no('这一单本来就能用它');
  return { can: 'tool', tool };
}

const bare = (host: string): string => host.replace(/^www\./, '');
/** 精确到主机名，只把 www. 前缀看成同一个；子域、上级域都不算。 */
export const sameSite = (site: string, host: string | undefined): boolean => host !== undefined && bare(site) === bare(host);
function covers(have: GrantTarget, want: GrantTarget): boolean {
  if (have.can === 'read' && want.can === 'read') return have.path === want.path || !!have.dir && inside(have.path, want.path);
  if (have.can === 'tool' && want.can === 'tool') return have.tool === want.tool && (have.site === undefined || sameSite(have.site, want.site)) && (want.files ?? []).every((f) => have.files?.includes(f));
  if (have.can === 'login' && want.can === 'login') return have.app === want.app;
  return false;
}
// 主人拒过之后又补了话，可能就是改主意了，允许再问一次。
function refusedByOwner(ledger: Ledger, ticketId: string, grant: GrantTarget): boolean {
  return (ledger.db.prepare(`SELECT detail FROM approvals a WHERE ticket_id=? AND action='task_grant' AND status='denied'
    AND NOT EXISTS (SELECT 1 FROM steers s WHERE s.ticket_id=a.ticket_id AND s.created_at>a.decided_at AND s.op_id NOT LIKE 'task-grant%' AND s.op_id NOT LIKE 'approval-result:%')`).all(ticketId) as { detail: string }[])
    .some((row) => covers((JSON.parse(row.detail) as { grant: GrantTarget }).grant, grant));
}

/** 这一轮放开了的只读路径，目录以分隔符结尾。每次重新核对：批了以后被换成软链、挪走、夹进密钥的，不再算。 */
export function grantedReads(ledger: Ledger, ticketId: string, assignmentId: string, places: Places, deep = false): string[] {
  return liveGrants(ledger, ticketId, assignmentId).flatMap(({ target: g }) => {
    if (g.can !== 'read') return [];
    try {
      if (realPath(g.path, places) !== g.path || statSync(g.path).isDirectory() !== !!g.dir) return [];
      if (deep && g.dir) checkDir(g.path);
      return [g.dir ? g.path + sep : g.path];
    } catch (error) { if (error instanceof Refused || (error instanceof Error && 'code' in error)) return []; throw error; }
  });
}
