// 没仓库的任务（SPEC 第七章第二档）：目录、产物、提示词、产物怎么发回来话的渠道。
import { existsSync, mkdirSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { ChannelSendPayload, Via } from '@yuan/shared';
import type { Config } from '../config.ts';
import type { Ledger } from '../ledger/db.ts';
import { isCustom, labelOf } from '../agent/brain/custom.ts';
import { resolveHands, TEMPLATES_DIR } from '../agent/hands/paths.ts';
import type { Hands } from '../agent/types.ts';
import { DELIVERY_RULE, selectDeliverables } from './deliverables.ts';

// 目录名用标题：Banz 在 Finder 和渠道里的路径提示里一眼认得出。
export function dirName(title: string): string {
  // eslint-disable-next-line no-control-regex
  const name = title.replace(/[/\\:*?"<>|\u0000-\u001f\u007f]/g, '-').replace(/^[.\s]+|[.\s]+$/g, '');
  return [...name].slice(0, 40).join('').replace(/[.\s]+$/, '') || '任务';
}

// 重名加 -2、-3：不覆盖别人的目录。
function freshDir(base: string): string {
  let dir = base;
  for (let n = 2; existsSync(dir); n++) dir = `${base}-${n}`;
  mkdirSync(dir, { mode: 0o700 });
  // 记真路径：权限判定拿 realpath 比，/var → /private/var 这类软链会让比较对不上。
  return realpathSync(dir);
}

export function taskDirFor(workspace: string, title: string): string {
  mkdirSync(workspace, { recursive: true, mode: 0o700 });
  return freshDir(join(workspace, dirName(title)));
}

/**
 * 没仓库的票在哪做：同一件事接着做的单子共用项目目录、就地改，免得每单整包拷一份。
 * 项目目录正被一张没结束的票当工作目录用时（同一件事派给几个工人对比），这一单进它下面自己那一格：几样活同时做的叫那样活的名字，同一件事派给几个工人对比的叫工人名。
 */
export function projectDirs(workspace: string, o: { title: string; project?: string; from?: string; cell: string; busy: (dir: string) => boolean }): { projectDir: string; taskDir: string; joined: boolean } {
  const dir = o.project !== undefined ? join(workspace, dirName(o.project)) : o.from;
  if (dir === undefined) { const fresh = taskDirFor(workspace, o.title); return { projectDir: fresh, taskDir: fresh, joined: false }; }
  // 点名的项目已经有了就接着用，不加 -2。
  const joined = o.project === undefined || existsSync(dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const projectDir = realpathSync(dir);
  return { projectDir, taskDir: o.busy(projectDir) ? freshDir(join(projectDir, dirName(o.cell))) : projectDir, joined };
}

/**
 * 第三方工人自己只认工作目录：Antigravity 的读文件工具连上一层的项目目录都拒，Carbon 那单只好用 python 一段段打印，上下文垫到 17 万。
 * 固定规矩里说能读的几处（workspace、桌面、文稿、下载）作为附加目录交给它；它的命令行本来就不受这个限制。
 */
export function readableDirs(dataDir: string, home: string): string[] {
  return [join(dataDir, 'workspace'), ...['Desktop', 'Documents', 'Downloads'].map(d => join(home, d))].filter(d => existsSync(d)).map(d => realpathSync(d));
}

export function plainTaskDir(mandate: string): string | null {
  const m = JSON.parse(mandate) as { repo?: string | null; task_dir?: string };
  return m.repo === null && m.task_dir !== undefined ? m.task_dir : null;
}

/** 没仓库的票属于哪个项目目录；改版前的票没记项目，它的任务目录就是项目目录。 */
export function plainProjectDir(mandate: string): string | null {
  const m = JSON.parse(mandate) as { repo?: string | null; task_dir?: string; project_dir?: string };
  return m.repo === null ? m.project_dir ?? m.task_dir ?? null : null;
}

export type Artifact = { path: string; rel: string; name: string; size: number };
/**
 * 任务目录下的普通文件，递归；点开头的文件和目录不算产物。
 * since、skip 让共用项目目录的单子只交自己这一单新建或改过的：前几单留下的没动过的文件、别的票的子目录都不算。
 */
export function listArtifacts(dir: string, o: { since?: number; skip?: string[] } = {}): Artifact[] {
  if (!existsSync(dir)) return [];
  const out: Artifact[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.name.startsWith('.')) continue;
      const path = join(d, e.name);
      if (e.isDirectory()) { if (!o.skip?.includes(path)) walk(path); continue; }
      if (!e.isFile()) continue;
      const st = statSync(path);
      if (o.since === undefined || st.mtimeMs >= o.since) out.push({ path, rel: relative(dir, path), name: e.name, size: st.size });
    }
  };
  walk(dir);
  return out;
}

export const plainHands = (dataDir: string, config: Config | undefined): Hands => resolveHands(dataDir, config ?? ({ hands: { write: [], read: [] } } as unknown as Config));

// 看板照这个版式排：头一行放大当标题，- [x] 排成验过的清单，> [!…] 排成一张要主人看的卡。写成普通 Markdown，在别处打开也读得通。
export const REPORT_FORMAT = '每开始一段新的事，先用一句短话说要做什么，再动手；主人看过程看的就是这些话。\n'
  + '最后一条消息是写给主人看的交代，不是填表：\n'
  + '- 第一行只写一句结论，三十字以内；没做成就说卡在哪。数字最多带一两个，别的放后面。\n'
  + '- 空一行，用两三句话或几条短要点说最要紧的：改变了什么、关键数字、成品是哪几个文件。前后对比、几样并列的用表格。过程不写。\n'
  + '- 验过的一条一行「- [x] 怎么验的，看到什么」；该验没验成的写「- [ ] 什么没验，为什么」。没验过不打勾。\n'
  + '- 要主人拍板或动手的，写成引用块，头一行是「> [!IMPORTANT]」，下一行起写内容；不用他做、但不知道会吃亏的，头一行用「> [!NOTE]」。没有就不写。\n'
  + '- 不用「做了什么」「没做什么」这类小标题，没内容的部分整段省掉。\n';
const DOC_RULE = `交给主人看的文档照现成的版式写：Markdown 照 ${TEMPLATES_DIR}/report.md；HTML 先把 ${TEMPLATES_DIR}/report.html 拷进当前目录再填内容，样式不用另写，用不上的块删掉。主人点名要别的样子就照他的。\n`;

export const PLAIN_RULES = '固定规矩：只在当前目录写文件，成品都放这里；桌面、文稿、下载和 workspace 可以读；网络是放开的；查资料用自带的搜索和读网页，结论里带上来源链接。推送、发布、发给别人这类动作会被拦下，等主人批。\n'
  + '只做任务目标里要的，没要求的别多做；觉得还该做别的，不要动手，在最后的交代里用「> [!NOTE]」单列「另外发现：」留给主人定；为完成任务不得不动到别处的，也照样单列「另外改了：」写明原因。\n'
  + '遇到必须有人拍板的内容性问题，先把已完成的部分存进当前目录，结束本轮，消息最后单独一行写 YUAN_QUESTION: <问题>；能自己决定的不要问；这个标记不能用来申请权限，也不赋予任何权限。请使用这一行，core 最多追问一次；仍无标记且像问题时会把最终原文转交主人；不要只在普通文字里问。\n'
  + DOC_RULE + REPORT_FORMAT + '一共不超过 600 字。' + DELIVERY_RULE;
// 元的子 agent 的命令行只连得上包仓库，查资料走 core 给的搜索和读网页。
export const PLAIN_RULES_SUBAGENT = PLAIN_RULES.replace('网络是放开的；查资料用自带的搜索和读网页，结论里带上来源链接。', '命令行连不出去（只到包仓库）；查资料用 WebSearch 和 WebFetch 这两个工具，结论里带上来源链接。');
// open 档不进沙盒、不出卡：地板动作由命令垫片当场拦下，工人照常把别的做完。
// 只说工人自己不知道的事（推送归元、交代的版式、提问那一行、地板会被拦），它本来会的不教，免得汇报变长。
const OPEN_FLOOR_RULE = '推送、合并、发布、部署、对外发评论会被当场拦下，别换写法重试，把别的做完，在汇报里写明。';
export const OPEN_REPO_RULES = '固定规矩：在当前目录里做，做完本地提交，不推送（推送由元来做）。\n'
  + '任务目标之外顺手改了什么、发现了什么，在汇报里说。\n'
  + REPORT_FORMAT
  + '非得主人拍板才能往下做的，先提交已完成的部分，结束本轮，最后单独一行写 YUAN_QUESTION: <问题>；能自己定的自己定。\n'
  + OPEN_FLOOR_RULE + DELIVERY_RULE;
export const OPEN_PLAIN_RULES = '固定规矩：成品都放在当前目录。查到的结论带上来源链接。\n'
  + '任务目标之外顺手做了什么、发现了什么，在汇报里说。\n'
  + DOC_RULE + REPORT_FORMAT
  + '非得主人拍板才能往下做的，先把已完成的部分存进当前目录，结束本轮，最后单独一行写 YUAN_QUESTION: <问题>；能自己定的自己定。\n'
  + OPEN_FLOOR_RULE + DELIVERY_RULE;
export const PLAIN_RESUME = '上一轮被中断。先看任务目录里已有的文件，不要重做已完成的部分。\n';
// Claude Code 把被取消的命令写成「用户拒绝」，暂停和补充打断一样要讲明不是拒绝。
export const PAUSE_NOTE = '主人按了暂停，现在让你接着做。被打断的命令如果显示 rejected、doesn\'t want to proceed 或要你停下，那只是暂停，不是拒绝，也不是禁止；任务需要就重新执行。\n';
export const PLAIN_STEER_RESUME = '上一轮是元为转交下面的补充而打断的。被打断的命令如果显示 rejected、doesn\'t want to proceed 或要你停下，那只是这次打断，不是拒绝，也不是禁止；任务需要就重新执行。先看任务目录里已有的文件，不要重做已完成的部分，按补充调整后继续完成原任务。\n';

const WORKER_NAMES: Record<string, string> = { 'claude-code': 'Claude Code', codex: 'Codex' };
export function workerName(ledger: Ledger, worker: string): string {
  if (!isCustom(worker)) return WORKER_NAMES[worker] ?? worker;
  const model = ledger.db.prepare('SELECT label, model FROM brain_models WHERE id=?').get(worker) as Parameters<typeof labelOf>[0] | undefined;
  return model ? labelOf(model) : worker;
}

type FileEffect = { op: string; kind: 'channel_send'; payload: ChannelSendPayload };
/**
 * 这一批里交了产物的没仓库任务，各出一条只带文件的 channel_send，发到派活时的渠道。
 * 工人事实行不进轮（report_managed），所以汇报那条 source='report' 要展开回它覆盖的事实。
 */
export function taskFileEffects(ledger: Ledger, inboundIds: string[], turnId: string | null = null): FileEffect[] {
  const db = ledger.db;
  const workerIds = inboundIds.flatMap((id) => {
    const batch = db.prepare('SELECT fact_ids FROM report_batches WHERE inbound_id=?').get(id) as { fact_ids: string } | undefined;
    if (!batch) return [id];
    const factIds = JSON.parse(batch.fact_ids) as number[];
    // 完成事实的 op 是 ticket:<任务>:<派次>:ended:done，按派次找回那条事实行。
    return factIds.flatMap((f) => {
      const fact = db.prepare("SELECT ticket_id,op_id FROM report_facts WHERE id=? AND category='done'").get(f) as { ticket_id: string; op_id: string } | undefined;
      const assignment = fact?.op_id.split(':')[2];
      if (!fact || !assignment) return [];
      const row = db.prepare("SELECT id FROM inbound WHERE source='worker' AND ticket_id=? AND json_extract(body,'$.assignment_id')=? AND json_extract(body,'$.outcome')='done' ORDER BY rowid DESC LIMIT 1").get(fact.ticket_id, assignment) as { id: string } | undefined;
      return row ? [row.id] : [];
    });
  });
  const effects: FileEffect[] = [];
  for (const id of [...new Set(workerIds)]) {
    const row = db.prepare("SELECT i.body,i.ticket_id,t.mandate,t.origin_via FROM inbound i JOIN tickets t ON t.id=i.ticket_id WHERE i.id=? AND i.source='worker'").get(id) as { body: string; ticket_id: string; mandate: string; origin_via: Via } | undefined;
    if (!row || row.origin_via === 'web' || plainTaskDir(row.mandate) === null) continue;
    const facts = JSON.parse(row.body) as { outcome?: string | null; artifacts?: { path: string; name?: string }[]; deliverables?: string[] };
    if (facts.outcome !== 'done' || !facts.artifacts?.length) continue;
    const files = selectDeliverables(facts.artifacts, facts.deliverables, plainTaskDir(row.mandate) ?? undefined).map(a => a.path);
    if (!files.length) continue;
    effects.push({ op: `files:${row.ticket_id}:${id}`, kind: 'channel_send', payload: { via: row.origin_via, text: '', files, proactive: true, turn_id: turnId } });
  }
  return effects;
}
