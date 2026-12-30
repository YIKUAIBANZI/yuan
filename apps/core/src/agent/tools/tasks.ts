import { ACTION_CATEGORIES, actionLabel, type Steer, type Ticket, type Via, type WorkerView } from '@yuan/shared';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { basename, join } from 'node:path';
import { approvalHint } from '../../ledger/approval-executors.ts';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { z } from 'zod';
import { SYSTEM_TIMEZONE, type Config } from '../../config.ts';
import { logFailure } from '../../log.ts';
import type { Ledger } from '../../ledger/db.ts';
import { requestSteer, SteerError, steerNext, steerWording } from '../../ledger/steers.ts';
import { selfRetry } from '../../ledger/inbox-actions.ts';
import { taskWorkerResult } from '../../ledger/worker-results.ts';
import { botTicket, cancelTicket, workersFull } from '../../bots/assign.ts';
import { relayMandate } from '../../bots/relay.ts';
import { Tickets, type ContinueFrom, type DispatchInput, type InputProduct, type RefProduct } from '../../ledger/tickets.ts';
import { LIVE_ASSIGNMENT_TICKETS_SQL, ticketBranch } from '../../ledger/assignments.ts';
import { ticketVersions } from '../../ledger/kept.ts';
import { checkRefs, takeRefs, type RefArg } from '../../ledger/refs.ts';
import { namedElsewhere, searchTickets } from '../../ledger/related.ts';
import { recordReceipt } from '../../ledger/receipts.ts';
import type { MemoryWriter } from '../../memory/writer.ts';
import { readArchive } from '../../memory/archive.ts';
import { repoNotesForBrief } from '../../memory/repo-notes.ts';
import { tasteBlock } from '../../taste/store.ts';
import type { WorkersRegistry } from '../../workers/registry.ts';
import { precheck } from '../../policy/precheck.ts';
import { ownerAsked, ownerSaidJust } from '../../policy/asked.ts';
import { getPermissionPolicy } from '../../settings/store.ts';
import { deniedByPolicy } from '../../workers/run/permissions.ts';
import { listArtifacts, plainProjectDir, plainTaskDir, projectDirs, workerName } from '../../workers/task-dir.ts';
import { failReason, handoffText, recommendWorker, takeOver, unfinished } from '../../workers/takeover.ts';
import { branchTip } from '../../workers/worktree.ts';
import type { Standing } from '../brain/types.ts';
import { oneLine, result } from '../data.ts';
import { callOps } from '../replay-tools.ts';
import { APART_FROM, candidateLine, maybeSame, ownerWords, type MaybeSame } from './same.ts';
import { attachTicket } from '../../episodes/episodes.ts';
import { reopenIfDone } from '../../feedback/index.ts';
import { acceptFromChat, resultRefusal } from '../../ledger/accept.ts';
import { acceptanceSchema, type AcceptanceCheck } from '../../verify/index.ts';
import { peersOf, switchModel, usedModel } from '../../workers/peers.ts';
import { pickWorker } from '../../workers/pick.ts';
import { ownerChoseWorker } from '../../ledger/worker-quota.ts';
import { quotaWord } from '../../workers/quota.ts';
import { blockedWorkers, cliModel, firstWorkerOf, outOfMoney, subagentModel, workerViews, type WorkerContext } from '../../workers/status.ts';
import { checkModelEffort, modelLine, type Catalogs } from '../../workers/models.ts';
import { resolveAllow } from '../../workers/worker-tools.ts';
import { CHOOSE } from '../device-notes.ts';
import type { McpToolInfo } from '../mcp.ts';
import { listSkills, recordSkillUse, skillText } from '../skills.ts';
import { buildPack, ownerPreferences } from '../../workers/brief.ts';
import { inFlight, landBranch, SELF_REPO, SELF_SKILL } from '../../ops/self.ts';
const nonempty = z.string().trim().min(1);
/** 一件活自己挑的技能上限。主人点名钉的和改元自己那份在后面由代码加，不占名额。 */
export const SKILLS_MAX = 3;
const TITLE_CHARS = 24;
export const refsSchema = z.array(z.strictObject({ ticket_id: nonempty, take: nonempty, files: z.array(nonempty).optional(), excerpt: nonempty.optional() }));
export const REFS_PARAM = { type: 'array', description: '只借旧任务的一点内容来参考（表头、版式、几个数）时填。旧的那份不动，照旧自己验收；工人拿到的是固定副本。它不决定放哪：还是同一个项目的，另填 project。不带仓库的来源，excerpt 和 files 至少给一样；带仓库的可以都不给，记那单的仓库和提交。', items: { type: 'object', properties: {
  ticket_id: { type: 'string', minLength: 1 }, take: { type: 'string', minLength: 1, description: '只借什么，写给工人看' }, files: { type: 'array', items: { type: 'string', minLength: 1 }, description: '那张票交过的文件名。这一单带仓库时优先用 excerpt：沙盒里的工人读不到仓库外的文件' }, excerpt: { type: 'string', minLength: 1, description: '摘出来的原文；借表头就给列名' } }, required: ['ticket_id', 'take'], additionalProperties: false } };
export const SKILLS_HINT = '工人必须照着做的技能名，最多 3 个，挑最对得上的。主人 @ 工人时点的技能和改元自己代码的那份，core 自己会带上，不用填';
// 每轮只带服务名：工具全名有几百个，要挑单个时才调 list_worker_tools 看。
function serverLine(catalog: McpToolInfo[]): string {
  const servers = new Map(catalog.map((t) => [t.server, t.account]));
  const names = [...servers].map(([server, account]) => `${server}${account ? `（${account}）` : ''}`).join('、');
  // 接着聊的会话看不到工具说明的更新，中途加的账号靠这里知道哪台是哪个。
  return `外部工具（工人默认一个都没有；这件事用得上才给，tools 里写服务名；主人点名时照他的。要给工人单个工具，或看哪些要主人批，调 list_worker_tools）：${names}${[...servers.values()].some(Boolean) ? `\n${CHOOSE}` : ''}`;
}
function toolLines(catalog: McpToolInfo[]): string {
  const servers = new Map<string, string[]>(), accounts = new Map<string, string>();
  for (const t of catalog) {
    servers.set(t.server, [...servers.get(t.server) ?? [], `${t.name}${t.gate ? '★' : ''}`]);
    if (t.account) accounts.set(t.server, `（${t.account}）`);
  }
  const choose = accounts.size ? `\n${CHOOSE}` : '';
  return `外部工具（工人默认一个都没有；这件事用得上才给，传 tools：整台写服务名，单个写「服务名.工具名」；主人点名时照他的。带 ★ 的工人调用后不会当场执行，要等主人批）：\n${[...servers].map(([server, names]) => `- ${server}${accounts.get(server) ?? ''}：${names.join('、')}`).join('\n')}${choose}`;
}
// 每轮现算，元挑工人时看到的是此刻的状态和额度，次序是主人排的。
function workerLines(ctx: WorkerContext, workers: WorkersRegistry, now: Date): string {
  return workerViews(ctx, workers, now).map((w) => {
    const models = modelLine(ctx.catalogs?.peek(w.name) ?? []); const peer = w.status.ok ? undefined : peersOf(ctx, workers, w.name, now)[0];
    return `- ${w.name}：${w.family}，模型 ${w.model ?? '跟账号默认'}，${w.status.word}，手上 ${w.running} 件；擅长：${w.note}${models ? `；${models}` : ''}${peer ? `；停了，水平相近的：${peer.worker} 用 ${peer.model}` : ''}`;
  }).join('\n');
}
// 元照主人的习惯派活靠它：同名的只留最近一张，专岗派的和接手的不算他的安排。
function recentDispatches(ctx: WorkerContext, workers: WorkersRegistry): string {
  const rows = ctx.ledger.db.prepare(`SELECT id,title,mandate,json_extract(mandate,'$.keep_worker') AS named,MAX(rowid) AS n FROM tickets
    WHERE bot_id IS NULL AND title<>? AND json_extract(mandate,'$.for_ticket') IS NULL AND json_extract(mandate,'$.continue_from.worker') IS NULL
    GROUP BY title ORDER BY n DESC LIMIT 10`).all('[已忘掉]') as { id: string; title: string; mandate: string; named: number | null }[];
  return rows.map((r) => {
    // 主人半路换过人的，他要的是换上来的那个；额度用完元自己换的，看原来那个。
    const worker = (r.named ? new Tickets(ctx.ledger).latest(r.id)?.worker : firstWorkerOf(ctx.ledger, r.id)) as string; const model = usedModel(ctx, workers, worker, r); const title = [...oneLine(r.title)];
    return `- ${title.length > TITLE_CHARS ? `${title.slice(0, TITLE_CHARS).join('')}…` : title.join('')} → ${worker}${model === null ? '' : ` ${model}`}${r.named ? '（主人点名）' : ''}`;
  }).join('\n');
}
// 每轮现算：元看得到最近在做的那几件事，接着做时填同一个项目名。改版前的票没记项目，任务目录就是项目；专岗派的，项目是它那件活的；专岗自己做的也算。
function recentProjects(ledger: Ledger): string[] {
  const rows = ledger.db.prepare(`SELECT dir FROM (
    SELECT COALESCE(json_extract(b.mandate,'$.project_dir'),json_extract(t.mandate,'$.project_dir'),json_extract(t.mandate,'$.task_dir')) AS dir,t.updated_at AS at
      FROM tickets t LEFT JOIN tickets b ON b.id=json_extract(t.mandate,'$.for_ticket') WHERE (json_type(t.mandate,'$.repo')='null' OR t.bot_id IS NOT NULL) AND json_extract(t.mandate,'$.task_dir') IS NOT NULL
    UNION ALL SELECT project_dir,updated_at FROM plans WHERE project_dir IS NOT NULL) GROUP BY dir ORDER BY MAX(at) DESC`).all() as { dir: string }[];
  // 没写文件的活目录已经收掉了，主人自己删了的也不列。
  return [...new Set(rows.filter((r) => existsSync(r.dir)).map((r) => basename(r.dir)))].slice(0, 12);
}

/** 派活要看的三块，会变，所以走每轮背景、不写进工具说明：续跑的会话看不到说明的更新。外部工具只带服务名，全名在 list_worker_tools。
 * 专岗做票时项目是定好的，不列名单。 */
export function dispatchBlocks(o: { ledger: Ledger; workers: WorkersRegistry; status: Omit<WorkerContext, 'ledger'>; catalogs?: Catalogs; externalTools?: (() => McpToolInfo[]) | undefined; forTicket?: string | undefined }): Standing[] {
  const catalog = o.externalTools?.() ?? []; const projects = o.forTicket ? [] : recentProjects(o.ledger);
  const ctx: WorkerContext = { ledger: o.ledger, catalogs: o.catalogs, ...o.status }; const recent = recentDispatches(ctx, o.workers);
  return [
    { name: '工人', text: `工人（派活时挑；名字：哪家，模型，状态，手上几件；擅长；可选的模型）：\n${workerLines(ctx, o.workers, new Date())}${recent && `\n最近怎么派的：\n${recent}`}` },
    { name: '外部工具', text: catalog.length ? serverLine(catalog) : null },
    { name: '最近动过的项目', text: projects.length ? `最近动过的项目（不带仓库的活，接着做时 project 填这里的名字）：${projects.join('、')}` : null },
  ];
}

export type DispatchArgs = { title: string; goal: string; repo?: string; worker?: string; model?: string; effort?: string; paths?: string[]; actions?: string[]; completion?: string[];
  acceptance?: AcceptanceCheck[]; allow_test_edits?: boolean; verify_level?: number; tools?: string[]; context?: string; skills?: string[]; asked?: string; project?: string; refs?: RefArg[] };
export type PrepExtra = { inputs: string[]; continueFrom?: string; srcEventIds: string[]; threadId: string; dryRun?: boolean;
  /** 清单里的一步：没仓库的落进这份清单的目录，dir 不给是还没建。 */
  plan?: { title: string; dir?: string };
  /** 清单里直接上一步的要求和它交来的话。 */
  upstream?: string;
  /** 替哪张专岗的票派的。 */
  forTicket?: string };
export type Prepared = { ok: true; input: DispatchInput } | { ok: false; code: string; text: string };
export type PrepOptions = { report?: Config['report']; ledger: Ledger; workers: WorkersRegistry; status: Omit<WorkerContext, 'ledger'>; dataDir: string; deviceId: string;
  repoAliases?: Record<string, string>; via: () => Via; externalTools?: () => McpToolInfo[]; timezone?: string;
  // 每个工人能点名的模型，调用前先 load 过这一家。null：写清单时已经校验过的自动开工，不再查（列模型要等各家 CLI，开工路径是同步的）。
  catalogs: Catalogs | null;
  /** 没点名工人时先用它（bot 定的那个），停了照 pickWorker 找人顶。派的那一刻现查。 */
  defaultWorker?: () => string | undefined;
  /** 元自己的仓库；测试换成临时仓库。 */
  selfRepo?: string };

/** 主人立过的规矩和口味：带给工人，也带给做票的专岗。 */
export function ownerRules(ledger: Ledger, dataDir: string): { preferences: string; taste: string } {
  const file = join(dataDir, 'memory', 'preferences.md');
  return { preferences: existsSync(file) ? ownerPreferences(readFileSync(file, 'utf8')) : '', taste: tasteBlock(ledger, ['work']) };
}

/** 派一单前的全部校验和准备，dispatch_task 和清单自动开工共用；不写账本。dryRun 只校验，不建任务目录、不碰 git。 */
export function dispatchPrep(o: PrepOptions): (args: DispatchArgs, extra: PrepExtra) => Prepared {
  const t = new Tickets(o.ledger, o.report); const ctx: WorkerContext = { ledger: o.ledger, catalogs: o.catalogs ?? undefined, ...o.status };
  return (args, extra) => {
    const no = (code: string, text: string) => ({ ok: false as const, code, text });
    const { acceptance, allow_test_edits: allowTestEdits, verify_level: verifyLevel, worker, model, effort, tools, context: told, skills: named = [], asked, project, refs = [], ...rest } = args;
    const known = listSkills(o.dataDir).map((k) => k.name);
    const unknownSkills = named.filter((n) => !known.includes(n));
    if (unknownSkills.length) return no('skill_unknown', `没有这些流程：${unknownSkills.join('、')}`);
    const unknownTools = tools?.length ? resolveAllow(o.externalTools?.() ?? [], tools).unknown : [];
    if (unknownTools.length) return no('tool_unknown', `没有这些外部工具：${unknownTools.join('、')}`);
    if ((model !== undefined || effort !== undefined) && worker === undefined) return no('worker_required', '点名模型或档位时要同时点名 worker');
    const w = worker === undefined ? undefined : o.workers.workers[worker];
    if (w && worker !== undefined && o.catalogs && (model !== undefined || effort !== undefined)) {
      const current = w.adapter === 'yuan-agent' ? subagentModel(ctx, w)?.id ?? null : cliModel(o.ledger, w);
      const checkedModel = checkModelEffort(o.catalogs.peek(worker), current, model, effort);
      if (!checkedModel.ok) return no(checkedModel.code, checkedModel.text);
    }
    const pick = worker === undefined ? pickWorker(ctx, o.workers, new Date(), o.defaultWorker?.()) : { worker, model, effort };
    const p = { ...rest, worker: pick.worker };
    if ((acceptance || verifyLevel !== undefined) && p.repo === undefined) return no('repo_only', 'acceptance、verify_level 只用于有仓库的任务');
    if (project !== undefined && p.repo !== undefined) return no('project_repo', 'project 只用于不带仓库的任务；带仓库的接着做用 continue_from');
    // 验收里点名的完成标准并进 completion，核实时才会真跑；precheck 只加不减。
    const completion = acceptance ? [...new Set([...(p.completion ?? []), ...acceptance.flatMap((c) => c.kind === 'criterion' ? [c.name] : [])])] : p.completion;
    const checked = precheck(p.repo === undefined ? { ...p, completion, asked: asked !== undefined } : { ...p, completion, asked: asked !== undefined, repo: o.repoAliases?.[p.repo] ?? p.repo }, o.workers, { ledger: o.ledger, timezone: o.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone, monthFull: ctx.monthFull?.() ?? null });
    if (!checked.ok) return no(checked.code, checked.reason);
    // 改元自己的单：做法不靠大脑记得带；主仓库里在途的改动工人看不见，先告诉它。
    const self = checked.repo === (o.selfRepo ?? SELF_REPO);
    const skills = self && known.includes(SELF_SKILL) ? [...new Set([...named, SELF_SKILL])] : named;
    const pending = self ? inFlight(checked.repo as string) : [];
    const context = pending.length ? `主仓库里这些文件有没提交的改动，你的分支里没有；改到它们时在汇报里点名：${pending.slice(0, 40).join('、')}\n${told ?? ''}` : told;
    let continueFrom: ContinueFrom | undefined;
    let fromProject: string | undefined;
    let fromDir: string | undefined;
    let handoff: string | undefined;
    if (extra.continueFrom !== undefined) {
      const from = t.get(extra.continueFrom);
      if (!from) return no('continue_unknown', `没有这张票：${extra.continueFrom}`);
      const fromRepo = (JSON.parse(from.mandate) as { repo?: string | null }).repo ?? null;
      // 接手没做成的票：记下原来的工人和一句原因，交接包进 brief；没开出分支、分支丢了也照样接，从仓库 HEAD 起。
      const failed = unfinished(from);
      const took = failed ? { worker: t.latest(from.id)?.worker ?? '', reason: failReason(o.ledger, from) } : {};
      if (fromRepo === null) {
        const dir = plainProjectDir(from.mandate);
        if (dir === null) return no('continue_no_dir', `「${from.title}」没有任务目录，没法接着它做`);
        if (checked.repo !== null) return no('continue_other_repo', `「${from.title}」不带仓库，新单也不带 repo`);
        fromProject = dir; fromDir = plainTaskDir(from.mandate) ?? dir;
        continueFrom = { ticket_id: from.id, title: from.title, dir: fromDir, ...took };
      } else {
        const branch = ticketBranch(o.ledger, from.id);
        if (branch === undefined && !failed) return no('continue_no_branch', `「${from.title}」还没开工，没有任务分支，没法接着它做`);
        // precheck 给的是真实路径，原票存的可能带软链（/var → /private/var），比之前也取真实路径。
        if (checked.repo !== (existsSync(fromRepo) ? realpathSync(fromRepo) : fromRepo)) return no('continue_other_repo', `「${from.title}」在 ${fromRepo}，新单要带同一个 repo`);
        const live = branch !== undefined && (extra.dryRun === true || branchTip(fromRepo, branch) !== null);
        if (!live && !failed) return no('continue_branch_gone', `「${from.title}」的分支 ${branch} 已经不在了`);
        continueFrom = { ticket_id: from.id, title: from.title, ...live && { branch }, ...took };
      }
      if (failed && !extra.dryRun) handoff = handoffText(o.ledger, from);
    }
    const inputs: InputProduct[] = [];
    for (const inputId of new Set(extra.inputs)) {
      const from = t.get(inputId);
      if (!from) return no('input_unknown', `没有这张票：${inputId}`);
      if (from.status !== 'ended') return no('input_not_done', `「${from.title}」还没做完，等它结束再派这一单`);
      if (from.branch_discarded_at !== null) return no('input_discarded', `「${from.title}」的分支已经丢了`);
      if (from.bot_id) {
        const files = relayMandate(from).hand?.outputs.map((f) => f.path) ?? [];
        if (!files.length) return no('input_failed', `「${from.title}」没留下能用的文件`);
        inputs.push({ ticket_id: from.id, title: from.title, files });
        continue;
      }
      const m = JSON.parse(from.mandate) as { repo: string | null; task_dir?: string };
      const branch = m.repo === null ? undefined : ticketBranch(o.ledger, from.id);
      // 没做成的单只要留下了东西（目录里的文件、任务分支）就能拿来用；没做成的单不登记产物，文件从目录里现找。
      const files = m.repo !== null ? [] : unfinished(from) ? m.task_dir === undefined ? [] : listArtifacts(m.task_dir, { unreadable: (path, error) => logFailure(o.dataDir, o.timezone ?? SYSTEM_TIMEZONE, 'artifact_dir_unreadable', error, { ticket_id: from.id, path }) }).map((f) => f.path)
        : (o.ledger.db.prepare('SELECT path FROM agent_files WHERE ticket_id=? ORDER BY path').all(from.id) as { path: string }[]).map((f) => f.path);
      if (unfinished(from) && (m.repo === null ? !files.length : branch === undefined)) return no('input_failed', `「${from.title}」没做成，也没留下能用的产物`);
      fromProject ??= plainProjectDir(from.mandate) ?? undefined;
      inputs.push(m.repo === null
        ? { ticket_id: from.id, title: from.title, dir: m.task_dir, files }
        : { ticket_id: from.id, title: from.title, repo: m.repo, branch });
    }
    const borrowed = checkRefs(o.ledger, refs, extra.dryRun === true);
    if (!borrowed.ok) return borrowed;
    const input: DispatchInput = { ...p, ...checked, ...(asked !== undefined && { asked }), acceptance, allowTestEdits, ...(verifyLevel !== undefined && { verifyLevel }), ...(tools?.length && { tools }), ...(pick.model !== undefined && { model: pick.model }), ...(pick.effort !== undefined && { effort: pick.effort }),
      ...(continueFrom && { continueFrom }), inputs, originVia: o.via(), threadId: extra.threadId, nodeId: o.deviceId, srcEventIds: extra.srcEventIds };
    if (extra.dryRun) return { ok: true, input };
    // 专岗派的落进它那件活的目录（接力是它那一格）；它自己在等这单，不算占着。
    const owner = extra.forTicket === undefined ? undefined : t.get(extra.forTicket) as Ticket;
    const cell = owner && relayMandate(owner).task_dir;
    const from = cell ?? extra.plan?.dir ?? fromProject;
    const busy = o.ledger.db.prepare("SELECT 1 FROM tickets WHERE status<>'ended' AND json_extract(mandate,'$.task_dir')=? AND id IS NOT ?");
    const dirs = checked.repo === null ? projectDirs(join(o.dataDir, 'workspace', 'tasks'), { title: extra.plan?.title ?? owner?.title ?? p.title, ...(project !== undefined && { project }), ...(from !== undefined && { from }), ...(fromDir !== undefined && { at: fromDir }), cell: extra.plan || owner ? p.title : workerName(o.ledger, p.worker), busy: (dir) => busy.get(dir, extra.forTicket ?? null) !== undefined }) : undefined;
    const brief = JSON.stringify(buildPack({ ownerTexts: ownerWords(o.dataDir, o.deviceId, extra.srcEventIds), context, ...ownerRules(o.ledger, o.dataDir), repoNotes: checked.repo === null ? '' : repoNotesForBrief(o.dataDir, checked.repo), sops: skills.map((name) => ({ name, text: skillText(o.dataDir, name) ?? '' })), ...(extra.upstream !== undefined && { upstream: extra.upstream }), ...(handoff !== undefined && { handoff }) }));
    return { ok: true, input: { ...input, brief, refs: takeRefs(o.ledger, borrowed.refs), ...(dirs && { taskDir: dirs.taskDir, projectDir: dirs.projectDir, ...(dirs.joined && { joinedProject: true }) }) } };
  };
}

/** 此刻能派的工人，退回时列给元挑；余额用完的状态是「可用」，但不当候选。 */
const freeWorkers = (ctx: WorkerContext, workers: WorkersRegistry, except: string | undefined) => workerViews(ctx, workers, new Date()).filter((v) => v.status.ok && v.name !== except && !outOfMoney(ctx.ledger, v.name));
const freeLine = (free: WorkerView[]) => free.length ? `现在能派的：${free.map((v) => `${v.name}（擅长：${v.note}）`).join('；')}` : '现在没有别的能派的工人';

export type PinnedWorker = { worker: string; model?: string; effort?: string; skills?: string[] };

export function taskTools(options: { report?: Config['report']; ledger: Ledger; writer: MemoryWriter; workers: WorkersRegistry; status: Omit<WorkerContext, 'ledger'>; dataDir: string; deviceId: string; turnId: string; threadId: string; banzText?: string; selfRetry?: () => Record<string, string> | null; selfSwitch?: () => string[] | null; srcEventIds?: string[]; repoAliases?: Record<string, string>; via?: () => Via; wake: () => void; updated: (id: string) => void; externalTools?: () => McpToolInfo[]; timezone?: string;
  /** 停掉专岗正在做这张票的那一轮。 */
  stopTicket?: (ticketId: string) => void;
  /** 这一轮在做的 bot 票：派出的工人票记在它名下。 */
  forTicket?: string | undefined;
  /** 专岗自己那条对话：找旧任务时只看它在那里派的。 */
  conv?: string | undefined;
  // 不传就不列、不校验模型档位。
  catalogs?: Catalogs; defaultWorker?: () => string | undefined; selfRepo?: string;
  /** 主人本轮通过 @worker [model] [effort] 显式钉死的派工参数：代码级强制生效。 */
  pin?: (args: { worker?: string | undefined; model?: string | undefined; effort?: string | undefined }) => PinnedWorker | undefined }): AgentTool<object, unknown>[] {
  const t = new Tickets(options.ledger, options.report); const ctx: WorkerContext = { ledger: options.ledger, catalogs: options.catalogs, ...options.status }; const opOf = callOps(options.turnId, options.ledger.db);
  const prepare = dispatchPrep({ ...options, via: () => options.via?.() ?? 'web', catalogs: options.catalogs ?? null });
  const selfRepo = options.selfRepo ?? SELF_REPO;
  const paid = (name: string | undefined) => name !== undefined && options.workers.workers[name]?.adapter === 'yuan-agent';
  const isSelf = (id: string) => (JSON.parse(t.get(id)?.mandate ?? '{}') as { repo?: string | null }).repo === selfRepo;
  const summary = (op: string, value: unknown) => {
    if (!readArchive(options.dataDir, options.deviceId).some((e) => e.type === 'tool_summary' && e.op_id === op)) options.writer.toolSummary(JSON.stringify(value), options.turnId, op);
  };
  const schema = (fields: string[], required = fields) => ({ type: 'object', properties: Object.fromEntries(fields.map((f) => [f, { type: 'string', minLength: 1 }])), required, additionalProperties: false });
  return [
    { name: 'dispatch_task', label: '派工', description: `把主人的任务记入账本并安排工人。改代码的任务给 repo；调研、写长文档、整理一批文件这类不碰仓库的任务不给 repo，工人在自己的任务目录里做完交文件，这时不传 paths 和 completion。工人由你挑，传 worker：主人点名时照他的；没点名先照他的习惯（记忆里他说过的安排、「最近怎么派的」里他给同类活点过的名）；没有习惯可循再拿这件活对「擅长」挑；你要用的那个停了，换它那一行写的水平相近的，worker 和 model 一起传；拿不准就不传，由 core 挑。一轮里几件活可以派给不同工人，同一个工人也能同时接几单，每单是独立的会话；额度用完、没登录的别派，主人点名的除外（见 keep_worker）。主人点名模型或档位时传 model、effort，同时传 worker，只能用那个工人后面列出的。工人都列在每轮背景的「工人」那一块。repo 是 git 仓库的根目录，主人点名的仓库都能派；说的是你自己的毛病、要你自己多个本事（说话、看板、渠道、记忆、派活），就是改你自己的代码，repo 填 ${selfRepo}，goal 写清他会怎么用、用完该看到什么；主人写 ~ 或 ~/ 时原样传，由 core 展开，不要自己猜 home。声明要碰的路径 paths 和要做的动作类别 actions；主人这次明说要推送、合并、发布、部署时，把他那句原话一字不差地填进 asked，他没说就不填。拿不准主人要的结果长什么样（口径、形式、怎么算做到）时，先问他一个问题再派，把他的回答写进 goal。派之前先想：做完以后，旧的那份还要单独留着、单独收吗？不用就是接着改那一份，用 steer_task，不另派；要才新派。能不能派由代码预检判定，先调再说，返回拒绝时只转述原因。core 会自动把主人这一轮的原话附给工人；context 只写原话里没有的背景；skills 列工人必须照着做的技能名，最多 3 个，挑最对得上的（名字在系统提示的技能清单里，没列全的不带 name 调 skill 看）。`,
      parameters: { type: 'object', properties: { title: { type: 'string', minLength: 1 }, goal: { type: 'string', minLength: 1 }, repo: { type: 'string', minLength: 1 }, worker: { type: 'string', minLength: 1 }, model: { type: 'string', minLength: 1, description: '主人点名的，或顶上时用的模型 id，要同时传 worker' }, effort: { type: 'string', minLength: 1, description: '主人点名的档位，要同时传 worker' }, keep_worker: { type: 'boolean', description: '主人点名要这个工人时传 true：额度用完也不换人，挂着到点自己接着做。没点名不传' }, paths: { type: 'array', items: { type: 'string' }, description: '任务要碰的路径，相对 repo 或绝对路径' }, completion: { type: 'array', items: { type: 'string' }, description: '完成标准由 core 决定，通常不用传；这里只能加项，不能减项；可选 new_commit、clean_tree、tests_prove、tests_pass。core 默认要工人的测试证明改动（改动前失败、改动后通过）；tests_pass 是跑仓库全量测试，只在要全量时点名。' }, actions: { type: 'array', items: { type: 'string' }, description: `任务要做的动作类别，合法取值：${ACTION_CATEGORIES.join('、')}` },
        acceptance: { type: 'array', description: '代码任务的验收，工人结束后 core 逐条跑，全过才算做完。主人说了怎么算做完（跑哪条命令、要有哪些文件）就照他的传。core 默认要工人加或改的测试证明这次改动（改动前失败、改动后通过），不用写；另外要跑的命令（类型检查、lint）写成 command；要跑仓库全量测试才点名 criterion tests_pass。', items: { type: 'object', properties: { kind: { type: 'string', description: 'criterion、command、files 之一' }, name: { type: 'string', description: 'criterion：new_commit、clean_tree、tests_prove、tests_pass' }, cmd: { type: 'string', description: 'command：在 worktree 里跑的命令' }, cwd: { type: 'string', description: 'command：相对 worktree 的目录' }, expectExit: { type: 'integer', description: 'command：要求的退出码，默认 0' }, exist: { type: 'array', items: { type: 'string' }, description: 'files：必须存在的文件，相对 worktree' } }, required: ['kind'] } },
        context: { type: 'string', description: '原话里没有的背景。你在前台已经查过的，把结论和链接写进来，工人接着查，不从头搜' }, skills: { type: 'array', maxItems: SKILLS_MAX, items: { type: 'string' }, description: SKILLS_HINT },
        verify_level: { type: 'integer', minimum: 1, maximum: 4, description: '核实级别的下限。core 按改动自动判级（1 小改动只跑相关单测，2 加全量单测，3 加界面 e2e，4 高风险：全套且过了也停下等你 review），这里只能往上抬，不能压低。主人说要多验、或你知道这单风险比看起来大时才传。' },
        allow_test_edits: { type: 'boolean', description: '主人明说可以改已有测试时传 true，核实就不看旧测试的改动。不传时工人删改了旧测试，由元对着任务判：对得上照常算完成，对不上才停下交主人。' },
        asked: { type: 'string', minLength: 1, description: '主人这次明说要推送、合并、发布、部署、对外发评论时，他那句原话，一字不差。填了并且对得上，actions 里这几类就不再等批准：推送在核实通过后由 core 自动推，其余工人当场能做。他没说就不填。' },
        continue_from: { type: 'string', minLength: 1, description: '上一单的票号（list_tasks 里的 id）。同一个仓库要另起一单、又要用上一单还没合并的改动时带它，新单从那单的分支接着做；不带仓库的单带它，新单在那单的目录里接着做。同一件事接着做仍然用 steer_task 点名原来那单，除非要换工人；没做成的单接着做、额度用完停下的单换工人，用 takeover_task。' },
        inputs: { type: 'array', items: { type: 'string', minLength: 1 }, description: '这一单要把前几单的产物合进来时，传那几单的票号（list_tasks 里的 id）：前几单和这一单合成一份、主人只收一次才用，只是参考用 refs。core 把产物的绝对路径交给工人；那几单不再单独等验收，随这一单一起收。不带仓库又没填 project 时，这一单接着在第一单的项目目录里做。同一个仓库要接着上一单没合并的改动，用 continue_from。' },
        refs: REFS_PARAM, apart_from: APART_FROM,
        project: { type: 'string', minLength: 1, description: '不带仓库的活属于哪个项目，短名。同一件事接着做（补、改、核对、续写同一份成品）填同一个项目名，工人在同一个目录里就地接着改；同一件事同时派给几个工人对比也填同一个；拿项目里的成品再做出一份（照这张表写建议、出一版 PPT）也填那份成品的项目名，换了对象、只借个样子的不填；按期做的每期另起一单，填同一个项目，文件名带日期。新的事不填或起个短名；不相干的事别硬塞进同一个项目。带 repo 时不填。' },
        tools: { type: 'array', items: { type: 'string' }, description: '给工人的外部工具：服务名或「服务名.工具名」，服务名照每轮背景的「外部工具」那一块填，单个工具的名字调 list_worker_tools 看；没有那一块就不填' } }, required: ['title','goal'], additionalProperties: false },
      execute: async (_id, args) => {
        const op = opOf('dispatch', 'dispatch_task', args);
        const parsed = z.strictObject({ title: nonempty, goal: nonempty, repo: nonempty.optional(), worker: nonempty.optional(), model: nonempty.optional(), effort: nonempty.optional(), keep_worker: z.boolean().optional(), paths: z.array(z.string().min(1)).optional(), actions: z.array(z.string()).optional(), completion: z.array(z.string()).optional(), acceptance: acceptanceSchema.optional(), allow_test_edits: z.boolean().optional(), verify_level: z.number().int().min(1).max(4).optional(), continue_from: nonempty.optional(), inputs: z.array(nonempty).optional(), tools: z.array(nonempty).optional(), context: z.string().optional(), skills: z.array(nonempty).max(SKILLS_MAX).optional(), asked: nonempty.optional(), project: nonempty.optional(), refs: refsSchema.optional(), apart_from: z.array(nonempty).optional() }).safeParse(args);
        const reject = (value: { ok: false; code: string; reason: string } | MaybeSame) => { summary(op, { tool: 'dispatch_task', ...value }); return result(value); };
        if (!parsed.success) return reject({ ok: false, code: 'invalid_args', reason: parsed.error.message });
        const { continue_from: continueId, inputs: inputIds, keep_worker: asKeep, apart_from: apart = [], ...rawArgs } = parsed.data;
        // 主人本轮通过 @worker [model] [effort]（及 /skill）显式钉死的路由参数，代码级兜底强制生效。
        if (options.forTicket && (continueId || inputIds?.length || rawArgs.refs?.length || rawArgs.project || rawArgs.asked))
          return reject({ok:false,code:'ticket_scope',reason:'受托任务不能沿用别单项目、引用其他票或代传授权'});
        const pin = options.pin?.(rawArgs);
        const keepWorker = asKeep === true || pin !== undefined;
        const a = pin ? {
          ...rawArgs,
          // 元给的是另一家的型号，跟着换掉。
          ...(rawArgs.worker !== undefined && rawArgs.worker !== pin.worker && { model: undefined, effort: undefined }),
          worker: pin.worker,
          ...(pin.model !== undefined ? { model: pin.model } : {}),
          ...(pin.effort !== undefined ? { effort: pin.effort } : {}),
          ...(pin.skills?.length ? { skills: [...new Set([...(rawArgs.skills ?? []), ...pin.skills])] } : {}),
        } : rawArgs;
        if (a.asked !== undefined && !ownerAsked(options.ledger, options.turnId, a.asked)) return reject({ ok: false, code: 'asked_not_found', reason: 'asked 里这句在主人这件事说过的话里找不到。照他的原话一字不差地抄；他没这么说就去掉 asked，按要批准的派。原话不到 4 个字（比如「推吧」）也不算点头，照抄没用，请他说完整要做什么。' });
        const prior = options.ledger.db.prepare('SELECT payload FROM effects WHERE op_id=?').get(op) as { payload: string } | undefined;
        let id: string; let wait = '';
        if (prior) id = (JSON.parse(prior.payload) as { ticketId: string }).ticketId;
        else {
          if (options.catalogs && a.worker !== undefined && (a.model !== undefined || a.effort !== undefined)) await options.catalogs.load(a.worker);
          const full = options.forTicket === undefined ? undefined : workersFull(options.ledger, options.forTicket);
          if (full !== undefined) return reject({ ok: false, code: 'workers_full', reason: full });
          const now = new Date(); const until = keepWorker || a.worker === undefined ? undefined : blockedWorkers(options.ledger, options.workers.workers, now, a.model).get(a.worker);
          const free = until ? freeWorkers(ctx, options.workers, a.worker) : [];
          const peer = until && a.worker !== undefined ? peersOf(ctx, options.workers, a.worker, now, a.model)[0] : undefined;
          if (until && free.some((v) => !paid(v.name))) return reject({ ok: false, code: 'worker_blocked', reason: `${a.worker} ${quotaWord(until, now)}。${freeLine(free)}。${peer ? `先换水平相近的：${peer.worker} 用 ${peer.model}` : '按这件活换一个再派'}；没有接得住的，告诉主人几点恢复；主人点名非要 ${a.worker} 的，带 keep_worker 再派` });
          // 没有订阅的工人能接：照派，它撞了额度会挂着，到点自己续。
          if (until) wait = `。${a.worker} ${quotaWord(until, now)}，到点自己开工${free.length ? `；要马上做可以换 ${free.map((v) => v.name).join('、')}，按量付费，先问主人` : ''}`;
          const srcEventIds = options.srcEventIds ?? [];
          const extra = { inputs: inputIds ?? [], ...(continueId !== undefined && { continueFrom: continueId }), srcEventIds, threadId: options.threadId, ...(options.forTicket !== undefined && { forTicket: options.forTicket }) };
          if (options.forTicket === undefined) {
            // 填错的先退，仓库也在这里认成真实路径；还什么都没建。
            const dry = prepare(a, { ...extra, dryRun: true });
            if (!dry.ok) return reject({ ok: false, code: dry.code, reason: dry.text });
            const same = maybeSame({ ...options, srcEventIds }, { by: 'dispatch', title: a.title, text: [a.goal, a.project], repos: [dry.input.repo ?? null], known: [...continueId === undefined ? [] : [continueId], ...inputIds ?? [], ...(a.refs ?? []).map((r) => r.ticket_id), ...apart] });
            if (same) return reject(same);
          }
          const r = prepare(a, extra);
          if (!r.ok) return reject({ ok: false, code: r.code, reason: r.text });
          id = t.dispatch(op, { ...r.input, ...(options.forTicket !== undefined && { forTicket: options.forTicket }), ...(keepWorker && { keepWorker }) }).id;
          attachTicket(options.ledger, id, options.turnId);
          for (const name of a.skills ?? []) recordSkillUse(options.ledger, name, options.turnId);
        }
        const ticket = t.get(id); if (!ticket) throw new Error('派工记录不完整');
        const mandate = JSON.parse(ticket.mandate) as { needs_approval?: string[]; task_dir?: string; project_joined?: boolean; tools?: string[]; preapproved?: string[]; floor_allowed?: string[]; asked?: string; inputs?: InputProduct[]; refs?: RefProduct[]; continue_from?: ContinueFrom; model?: string };
        const policy = getPermissionPolicy(options.ledger); const floor = mandate.floor_allowed ?? [];
        const off = [...mandate.needs_approval?.includes('push') ? ['push'] : [], ...floor].filter((a) => deniedByPolicy(policy, a));
        const pushOff = off.includes('push'); const direct = floor.filter((a) => !off.includes(a));
        const auto = !pushOff && mandate.preapproved?.includes('push') === true;
        const needs = (mandate.needs_approval ?? []).filter((a) => a !== 'push' || !(auto || pushOff));
        const said = [...off.map((a) => a === 'push' ? '推送在权限里设成了「禁止」，做完不推，改动留在任务分支上' : `${actionLabel(a)}在权限里设成了「禁止」，不会做`), ...auto ? ['核实通过后 core 自动推送'] : [], ...direct.length ? [`工人能直接${direct.map(actionLabel).join('、')}`] : []];
        const assigned = t.latest(id)?.worker; if (!assigned) throw new Error('派工记录不完整');
        const value = { ok: true, ticket_id: id, status: ticket.status, worker: assigned, ...(mandate.model !== undefined && { model: mandate.model }), needs_approval: (mandate.needs_approval ?? []).filter((a) => a !== 'push' || !pushOff), ...(mandate.task_dir !== undefined && { task_dir: mandate.task_dir }), ...(mandate.tools && { tools: mandate.tools }), text: `任务已记下，派给 ${assigned}${mandate.model !== undefined ? `，用 ${mandate.model}` : ''}${mandate.task_dir !== undefined ? `，${mandate.project_joined ? '接着' : '工人'}在 ${mandate.task_dir} 里做` : ''}${mandate.tools ? `；给了外部工具：${mandate.tools.join('、')}` : ''}${said.length ? `；${said.join('，')}${mandate.asked ? `（主人说过：「${mandate.asked}」）` : ''}` : ''}${mandate.continue_from?.reason !== undefined ? `；接手「${mandate.continue_from.title}」（${workerName(options.ledger, mandate.continue_from.worker ?? '')} 没做完：${mandate.continue_from.reason}）` : ''}${mandate.inputs ? `；用的是${mandate.inputs.map((i) => `「${i.title}」`).join('')}的产物，它们随这一单一起验收` : ''}${mandate.refs ? `；只借来参考：${mandate.refs.map((x) => `「${x.title}」的${x.take}`).join('、')}，原件不动，也不跟着这一单验收` : ''}${needs.length ? `。这些动作要等你处理：${needs.map(actionLabel).join('、')}；${approvalHint(needs)}。` : ''}${wait}` };
        summary(op, { tool: 'dispatch_task', ...value, ...(apart.length && { apart_from: apart }) }); options.updated(id); options.wake(); return result(value);
      } },
    { name: 'takeover_task', label: '换人接着做', description: `没做成（失败、被停）的单要接着做，或没结束的单（在跑、主人暂停着、额度用完、受阻）要换个工人接着做时调用：主人说「换 xx 接着做」「让 xx 接手」「那个失败的接着做」都走这个，不另派、不重跑。没结束的单在原来那张票里换人（在跑的先让原工人停下，停稳了才换）：同一个目录、同一个分支，原工人到点不会再续，返回的 ticket_id 就是原票。没做成的单，core 照原票的目标、仓库、完成标准开一张接手票，新工人拿上一个工人的交接包（最后的汇报、没做完的原因、分支上的提交、handoff.md、最后说的话），带仓库的从原分支接着做，不带仓库的在原目录里接着做。worker 照主人点名的传；他说原来那个接着做就传原来的工人；没点名不传，core 先挑水平相近的，没有再挑别的能派的。model 只在主人点名型号时传，要同时传 worker。工人汇报进来、单停在额度上时，照来话里说的换，worker 必须传。额度停下的单要原来那个工人接着做不用这个：到重置时间它自己续，想现在就试用 steer_task。告诉主人时照返回的 text 说清是谁接手。`,
      parameters: schema(['ticket_id', 'worker', 'model'], ['ticket_id']), execute: async (_id, args) => {
        const p = z.strictObject({ ticket_id: nonempty, worker: nonempty.optional(), model: nonempty.optional() }).parse(args);
        const from = t.get(p.ticket_id); const was = from ? t.latest(from.id)?.worker : undefined;
        // 没有主人的话的一轮，只能把停在额度上的单换给此刻能派的人，换谁由元点名。按量付费的会花主人的真钱，要他开口。
        const self = options.selfSwitch?.() ?? null; const free = self === null ? [] : freeWorkers(ctx, options.workers, was).filter((v) => !paid(v.name));
        const refused = self === null ? null : !self.includes(p.ticket_id) ? { ok: false as const, code: 'not_switchable', text: '这一轮只能换停在额度上、还没换过人的那单' }
          : !free.some((v) => v.name === p.worker) ? { ok: false as const, code: 'worker_unavailable', text: `${p.worker === undefined ? '要点名换给谁' : p.worker === was ? `${p.worker} 就是停下的那个` : paid(p.worker) ? `${p.worker} 按量付费，会花主人的钱，他开口才能换给它` : `${p.worker} 现在派不了`}。${freeLine(free)}` } : null;
        if (refused) { summary(opOf('takeover', 'takeover_task', args), { tool: 'takeover_task', ...refused }); return result(refused); }
        const worker = p.worker ?? (was === undefined ? undefined : recommendWorker(ctx, options.workers, new Date(), was, from)?.worker) ?? was;
        if (p.worker !== undefined && p.model !== undefined) await options.catalogs?.load(p.worker);
        const checked = p.model === undefined || p.worker === undefined ? undefined : checkModelEffort(options.catalogs?.peek(p.worker) ?? [], null, p.model);
        const value = worker === undefined ? { ok: false as const, code: 'takeover_unknown', text: `没有这张票：${p.ticket_id}` }
          : !options.workers.workers[worker] ? { ok: false as const, code: 'worker_unknown', text: `没有这个工人：${worker}` }
          : p.model !== undefined && p.worker === undefined ? { ok: false as const, code: 'worker_required', text: '点名模型时要同时点名 worker' }
          : checked && !checked.ok ? checked
          : takeOver({ ledger: options.ledger, ...(options.report && { report: options.report }), prepare, modelFor: (ticket, was, to) => switchModel(ctx, options.workers, ticket, was, to) }, p.ticket_id, worker, p.model);
        summary(`takeover:${options.turnId}:${p.ticket_id}`, { tool: 'takeover_task', ...value });
        if (value.ok) {
          if (self === null) ownerChoseWorker(options.ledger, value.ticket_id);
          options.updated(p.ticket_id);
          if (value.ticket_id !== p.ticket_id) { attachTicket(options.ledger, value.ticket_id, options.turnId); options.updated(value.ticket_id); }
          options.wake();
        }
        return result(value.ok && self !== null ? { ...value, text: `${value.text}。一句话告诉主人就行，别的不用再做` } : value);
      } },
    { name: 'land_task', label: '合进来', description: '改元自己代码的任务做完后，改动停在任务分支上，主人用着的元里没有。他明说合进来、换上、上线时调用，把他那句原话一字不差地填进 asked；还没验收的会一起收下。撞了不会动主仓库，照返回的原因用 steer_task 让工人处理。合好后照返回的 text 告诉他怎么换上。', parameters: schema(['ticket_id', 'asked']), execute: async (_id, args) => {
      const p = z.strictObject({ ticket_id: nonempty, asked: nonempty }).parse(args);
      const land = () => {
        if (!ownerAsked(options.ledger, options.turnId, p.asked) && !ownerSaidJust(options.ledger, options.turnId, p.asked)) return { ok: false as const, code: 'asked_not_found', reason: 'asked 里这句在主人这件事说过的话里找不到。照他的原话一字不差地抄；他没明说要合就先问他。' };
        const ticket = t.get(p.ticket_id);
        if (!ticket) return { ok: false as const, code: 'not_found', reason: `账本里没有这个任务：${p.ticket_id}。先 list_tasks 看清单号。` };
        if (!isSelf(ticket.id)) return { ok: false as const, code: 'other_repo', reason: `「${ticket.title}」改的不是元自己的仓库，这里合不了。` };
        const refused = resultRefusal(options.ledger, ticket);
        if (refused) return refused;
        const branch = ticketBranch(options.ledger, ticket.id);
        if (branch === undefined || branchTip(selfRepo, branch) === null) return { ok: false as const, code: 'no_branch', reason: `「${ticket.title}」的任务分支不在了。` };
        const landed = landBranch(selfRepo, branch, ticket.title);
        // 等合成了再收，没合成就还挂着；验收过的它自己会跳过。
        if (landed.ok) acceptFromChat(options.ledger, { ticketId: ticket.id, turnId: options.turnId, asked: p.asked });
        return landed;
      };
      const value = land();
      summary(opOf('land', 'land_task', args), { tool: 'land_task', ticket_id: p.ticket_id, ...value }); options.updated(p.ticket_id); return result(value);
    } },
    { name: 'list_worker_tools', label: '看外部工具', description: '列出能给工人的外部工具全名，带 ★ 的要主人批。只在要给工人单个外部工具、或要看哪些要主人批时才看；整台给不用看。', parameters: schema([]), execute: async (_id, args) => {
      z.strictObject({}).parse(args);
      const catalog = options.externalTools?.() ?? [];
      return { content: [{ type: 'text' as const, text: catalog.length ? toolLines(catalog) : '没有外部工具' }], details: { ok: true } };
    } },
    { name: 'list_tasks', label: '查看任务', description: '读取任务账本与最近事件；已结束任务只列最近 20 张的摘要，需要详情再用 get_task；做完的任务要接着做，用 steer_task 点名它。主人提到以前的东西、最近 20 张里没有时，带 query 找：用成品名、项目名或那件事的说法。', parameters: schema(['query'], []), execute: async (_id, args) => { const { query } = z.strictObject({ query: nonempty.optional() }).parse(args); return result(query !== undefined ? searchTickets(options.ledger, query, 10) : t.list(20).map(task => task.ticket_status === 'ended' ? { id: task.id, title: task.title, ticket_status: task.ticket_status, outcome: task.outcome } : task)); } },
    { name: 'get_task', label: '任务详情', description: '读取一个任务的真实状态。', parameters: schema(['ticket_id']), execute: async (_id, args) => { const p = z.strictObject({ ticket_id: nonempty }).parse(args); const task = t.view(p.ticket_id); const versions = ticketVersions(options.ledger, p.ticket_id); const value = task ? { ...task, ...taskWorkerResult(options.ledger,p.ticket_id), ...(versions.length && { versions }) } : { error: '任务不存在' }; return result(value); } },
    { name: 'steer_task', label: '补一句', description: '主人说重做、再试一次时，先读 get_task 的核实结果和工人汇报，把你的方案（没过的是哪条、让工人怎么改、改完怎么验）写进 text 直接调用，不先列选项让他挑。工人汇报进来、核实没过时：没过的是工人改得了的，不等主人，带上 ticket_id 直接调用让它再改一次，只能续这一次；是环境问题、要真模型或真权限才验得了、或工人改不了的，不续，一两句告诉主人卡在哪，末行给 [[收下]] [[放弃]]。给当前 Thread 的任务补充或纠偏。只有一单工人在跑时直接调用，不用问，可省略 ticket_id；多单工人在跑时用任务名问主人；没有工人在跑时才从未结束票中选。同一件事要接着做（包括刚做完的那单），带上它的 ticket_id 调这个，不要另派：新单从仓库基线开分支，看不到上一单没合并的改动；已结束的单只有做完的能这样续。续做的还是原来那个工人；做完的要换工人接着做，用 dispatch_task 带 continue_from 和 worker；没做成的（失败、被停）接着做、额度用完停下的要换工人，都用 takeover_task。照返回的 next 转述工人接下来会怎样。转述只写主人要改什么。一张票只改它自己交的文件，主人要改的是别的票交的就补那张；补话里要用别的票的文件，写清路径、说明只读。', parameters: { ...schema(['text','ticket_id'],['text']), properties: { text: { type: 'string', minLength: 1 }, ticket_id: { type: 'string', minLength: 1 }, apart_from: { ...APART_FROM, description: '被 maybe_same 退回、确认就是要补这一张时，填看过的那几张票号再调' } } }, execute: async (_id,args) => {
      const p=z.strictObject({text:nonempty.max(20000),ticket_id:nonempty.optional(),apart_from:z.array(nonempty).optional()}).parse(args);const op=opOf('steer','steer_task',args);
      const prior=options.ledger.db.prepare('SELECT * FROM steers WHERE op_id=?').get(op) as Steer|undefined;
      if(prior){recordReceipt(options.ledger,options.turnId,'steer',prior.id,op);const value={...prior,wording:steerWording(prior)};summary(op,{tool:'steer_task',...value});options.updated(prior.ticket_id);options.wake();return result(value);}
      // 没有 Banz 的话的一轮只能走自己续；一轮里连调两次时，第二次卡已收口，在这里拦下。
      const self=options.selfRetry?.() ?? null;
      if(self!==null){const target=p.ticket_id ?? (Object.keys(self).length===1?Object.keys(self)[0]:undefined);const card=target===undefined?undefined:self[target];
        if(target===undefined||card===undefined){const value={ok:false,code:'not_retryable',text:'这一轮只能续停在核实没过的那单'};summary(op,{tool:'steer_task',...value});return result(value);}
        try{const value=selfRetry(options.ledger,card,p.text) as Steer;recordReceipt(options.ledger,options.turnId,'steer',value.id,op);summary(op,{tool:'steer_task',...value});options.updated(target);options.wake();return result({...value,wording:steerWording(value)});}
        catch(error){if(!(error instanceof SteerError))throw error;const value={ok:false,code:error.status,text:error.message};summary(op,{tool:'steer_task',...value});return result(value);}
      }
      let id=p.ticket_id;
      const bot=id===undefined?undefined:botTicket(options.ledger,id);
      if(bot){const value={ok:false,code:'bot_ticket',text:`这是交给「${bot.bot.name}」的活，补话用 steer_bot`};summary(op,{tool:'steer_task',...value});return result(value);}
      if(!id){const rows=options.ledger.db.prepare(`SELECT t.id,t.title,t.id IN (${LIVE_ASSIGNMENT_TICKETS_SQL}) AS has_live_assignment FROM subscriptions s JOIN tickets t ON t.id=s.ticket_id WHERE s.thread_id=? AND t.status<>'ended' AND t.bot_id IS NULL ORDER BY t.rowid`).all(options.threadId) as {id:string;title:string;has_live_assignment:number}[];
        const live=rows.filter(t=>t.has_live_assignment);const candidates=(live.length?live:rows).map(({id,title})=>({id,title}));
        if(candidates.length!==1){const value=candidates.length?{code:'ambiguous',text:`请主人指定任务：${candidates.map(t=>t.title).join('、')}`,candidates}:{code:'no_task',text:'没有进行中的任务'};summary(op,{tool:'steer_task',...value});return result(value);}id=candidates[0]?.id;
      }
      if(!id)throw new Error('任务匹配失败');
      const target=p.ticket_id===undefined?undefined:t.get(p.ticket_id);
      // 做完的票重开了会改它目录里的任何文件：主人点名的是别的票交的，先让元看清该补哪张。
      if(target?.outcome==='done'&&options.banzText!==undefined&&plainTaskDir(target.mandate)!==null){
        const named=namedElsewhere(options.ledger,{text:options.banzText,target:target.id,conv:options.conv});
        if(named&&!named.others.every(o=>p.apart_from?.includes(o.ticket_id))){
          const value:MaybeSame={ok:false,code:'maybe_same',candidates:named.others,reason:`还没补。主人点名的是「${named.file}」，不是「${target.title}」交的，是这张票交的：\n${named.others.map(candidateLine).join('\n')}\n要改它就照后面写的补那一张；两份都要改的，各补各的，别让一张票的工人改别的票的文件。确实就是要补「${target.title}」，把上面的票号填进 apart_from 再调一次。`};
          summary(op,{tool:'steer_task',...value});return result(value);
        }
      }
      reopenIfDone(options.ledger,id);
      try{const value=options.ledger.db.transaction(() => {const ended=t.get(id as string)?.status==='ended';const value=requestSteer(options.ledger,{ticketId:id as string,text:options.banzText ?? p.text,routerText:p.text,source:'router',op,reopen:p.ticket_id!==undefined});recordReceipt(options.ledger,options.turnId,'steer',value.id,op);const next=steerNext(options.ledger,value,ended);return next?{...value,next}:value;})();summary(op,{tool:'steer_task',...value,...(p.apart_from?.length&&{apart_from:p.apart_from})});options.updated(id);options.wake();return result(value);}
      catch(error){if(!(error instanceof SteerError))throw error;const value={ok:false,code:error.status,text:error.message};summary(op,{tool:'steer_task',...value});return result(value);}
    } },
    { name: 'accept_task', label: '验收', description: '主人明说收下一个做完的任务时调用（「收下」「验收」「可以」「没问题」「就这样」这类），把他那句原话一字不差地填进 asked。他在问、在挑毛病、或没明说收下，就不调：先查证据回他。只有一个任务等验收时可省略 ticket_id。停在核实（存疑或没过）的任务，他看过说没问题也用这个收下。', parameters: schema(['ticket_id','asked'],['asked']), execute: async (_id, args) => {
      const p = z.strictObject({ ticket_id: nonempty.optional(), asked: nonempty }).parse(args); const op = opOf('accept', 'accept_task', args);
      const value = !ownerAsked(options.ledger, options.turnId, p.asked, 2)
        ? { ok: false as const, code: 'asked_not_found', reason: 'asked 里这句在主人这件事说过的话里找不到。照他的原话一字不差地抄；他没明说收下就别验收，问他一句。只有一个字的也不算，请他说完整。' }
        : acceptFromChat(options.ledger, { ...(p.ticket_id !== undefined && { ticketId: p.ticket_id }), turnId: options.turnId, asked: p.asked });
      const shown = value.ok ? { ...value, text: `已验收「${value.title}」${value.doubt ? '，它原本停在核实，按做完收下' : ''}（主人说：「${p.asked}」）${isSelf(value.ticket_id) ? '。改动还在任务分支上，他现在用的元里没有：问他要不要合进来，他说合就调 land_task' : ''}` } : value;
      summary(op, { tool: 'accept_task', ...shown }); if (value.ok) options.updated(value.ticket_id); return result(shown);
    } },
    { name: 'cancel_task', label: '请求停止', description: '记录停止请求。只有一单在跑时，主人说“先停/停一下”就直接停它；多单时用任务名问要停哪一单。返回只代表已请求停止，确认退出前不能说已停止。', parameters: schema(['ticket_id']), execute: async (_id, args) => {
      const { ticket_id: ticketId } = z.strictObject({ ticket_id: nonempty }).parse(args); const op = opOf('cancel', 'cancel_task', args);
      // 交给专岗的票没有工人：票直接结束，没开做的不再做，在做的那一轮停掉。
      const bot = cancelTicket(options.ledger, ticketId);
      if (bot?.status === 'ended') return result({ ok: false, code: 'ended', already: true, ticket_id: ticketId, text: `「${bot.title}」已经结束了` });
      if (bot) {
        recordReceipt(options.ledger, options.turnId, 'stop', ticketId, op); options.stopTicket?.(ticketId);
        const value = { ok: true, ticket_id: ticketId, text: `「${bot.title}」停了，不再交给「${bot.bot.name}」做` };
        summary(op, { tool: 'cancel_task', ...value }); options.updated(ticketId); return result(value);
      }
      const value = options.ledger.db.transaction(() => {
        const value = t.cancel(op, ticketId); const ticket = t.get(ticketId); const a = t.latest(ticketId);
        if ((ticket?.status === 'ended' && ticket.outcome === 'cancelled') || (a?.cancel_kind === 'user' && ['stop_requested','stopped'].includes(a.status))) recordReceipt(options.ledger, options.turnId, 'stop', ticketId, op);
        return value;
      })(); summary(op, { tool: 'cancel_task', ticket_id: ticketId, ...value }); options.updated(ticketId); options.wake(); return result(value);
    } },
  ];
}
