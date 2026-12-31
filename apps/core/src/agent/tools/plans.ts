import type { AgentTool } from '@earendil-works/pi-agent-core';
import { z } from 'zod';
import type { Ledger } from '../../ledger/db.ts';
import type { MemoryWriter } from '../../memory/writer.ts';
import { readArchive } from '../../memory/archive.ts';
import { ownerAsked } from '../../policy/asked.ts';
import { acceptanceSchema, type AcceptanceCheck } from '../../verify/index.ts';
import { cancelPlan, finalFiles, judgeStep, writePlan, type PlanDeps, type PlanTurn, type Prepare } from '../plans.ts';
import { result } from '../data.ts';
import { callOps } from '../replay-tools.ts';
import { APART_FROM, maybeSame } from './same.ts';
import { REFS_PARAM, refsSchema, SKILLS_HINT, SKILLS_MAX, type DispatchArgs, type PrepExtra, type Prepared } from './tasks.ts';
import type { Catalogs } from '../../workers/models.ts';

const nonempty = z.string().trim().min(1);

/** 清单的一步按 dispatch_task 的参数去备：expect 就是票的 goal。 */
export function stepPrepare(prepare: (args: DispatchArgs, extra: PrepExtra) => Prepared): Prepare {
  return (s, extra) => prepare({ title: s.title, goal: s.expect, ...(s.repo !== undefined && { repo: s.repo }), ...(s.worker !== undefined && { worker: s.worker }),
    ...(s.model !== undefined && { model: s.model }), ...(s.effort !== undefined && { effort: s.effort }), ...(s.paths !== undefined && { paths: s.paths }),
    ...(s.actions !== undefined && { actions: s.actions }), ...(s.context !== undefined && { context: s.context }), ...(s.skills !== undefined && { skills: s.skills }),
    ...(s.refs !== undefined && { refs: s.refs }), ...(s.acceptance !== undefined && { acceptance: s.acceptance as AcceptanceCheck[] }) }, extra);
}

const stepSchema = z.strictObject({ key: nonempty, title: nonempty, expect: nonempty, bot: nonempty.optional(), checks: z.array(nonempty).max(8).optional(), avoid: nonempty.optional(), product_bot: nonempty.optional(), review_bot: nonempty.optional(), worker: nonempty.optional(), model: nonempty.optional(), effort: nonempty.optional(),
  after: z.array(nonempty).optional(), repo: nonempty.optional(), paths: z.array(nonempty).optional(), actions: z.array(nonempty).optional(), context: z.string().optional(),
  skills: z.array(nonempty).max(SKILLS_MAX).optional(), refs: refsSchema.optional(), acceptance: acceptanceSchema.optional() });

export function planTools(options: { conv?: string | undefined; forTicket?: string | undefined; ledger: Ledger; writer: MemoryWriter; dataDir: string; deviceId: string; turn: PlanTurn; deps: PlanDeps; catalogs?: Catalogs;
  // 清单变了：推给看板、收件箱，叫派工器去起新票或停票。
  changed: (planId: string) => void;
  /** 清单做完，最后一步是专岗做的：它交的文件挂到这一轮的回话上。 */
  deliver?: (paths: string[]) => void }): AgentTool<object, unknown>[] {
  const { ledger, turn, deps } = options; const opOf = callOps(turn.id, ledger.db);
  const prior = (op: string) => {
    const e = readArchive(options.dataDir, options.deviceId).find((e) => e.type === 'tool_summary' && e.op_id === op);
    return e && 'text' in e ? JSON.parse(e.text) as unknown : undefined;
  };
  const done = (op: string, tool: string, value: unknown) => {
    if (prior(op) === undefined) options.writer.toolSummary(JSON.stringify({ tool, ...value as object }), turn.id, op);
    return result(value);
  };
  const str = { type: 'string', minLength: 1 };
  const strs = { type: 'array', items: str };
  return [
    { name: 'plan', label: '清单', description: '主人一次交代几步接力的活时，写一张清单，core 照着派工。工人做完一步叫醒你判；专岗（填 bot）做完自己填交接单，每条都做到就直接接下一步，有没做到、没说清的和最后一步才叫醒你。不列清单的两种：一两步的你自己做；只用得上一个专岗的，用 assign_bot 整件交给它——主人连分几步、派几个工人、找谁核对都说了也一样，那是它带工人的事，照他的话写进 context。用到不同专业、不同外部服务才分给不同专岗，最多 3 个；同一份稿子、同一份代码只归一个人写。主人中途改要求：带 plan_id 重写，只改受影响的步骤，专岗做过的改到哪步重做哪步、等它的跟着重做，别的不动。整张重写：不传 plan_id 是新建；改的时候工人已经开工的步骤原样留着，reason 写为什么改。恰好一个终点（没有别的步骤等它）。产品与验收协作用单个带 repo 步骤，同时填 product_bot 和 review_bot。你自己是专岗时，步骤只能派工人：不填 bot、product_bot、review_bot，也没有 assign_bot。用户明确修改时保留原 plan_id、key、repo、两岗，填新要求和 reason。',
      parameters: { type: 'object', properties: { plan_id: str, title: str, reason: str,
        project: { ...str, description: '不带仓库的活属于哪个项目，短名。同一件事接着做（补、改、核对、续写之前做过的成品）填原来的项目名，名字在每轮背景的「最近动过的项目」里，这份清单就在那个目录里就地接着改；新的事不填，别把不相干的事硬塞进同一个项目。带 plan_id 改清单时不填，目录不换。' },
        apart_from: APART_FROM,
        steps: { type: 'array', minItems: 1, items: { type: 'object', properties: { key: { ...str, description: '短英文名，after 用它指这一步' }, title: str, expect: { ...str, description: '这一步要交什么，照主人的话写；就是工人的目标' },
          bot: { ...str, description: '交给哪个专岗；填了就不填 worker、repo 这些' }, checks: { ...strs, description: '专岗的步骤必填：怎么算好，一条一句，能照着查' }, avoid: { ...str, description: '专岗的步骤：不做什么、归哪一步' },
          worker: str, model: { ...str, description: '要同时传 worker' }, effort: { ...str, description: '要同时传 worker' }, after: { ...strs, description: '等哪几步的 key；能同时做的不要互相等' },
          product_bot: str, review_bot: str, repo: { ...str, description: '改代码的步骤带' }, paths: strs, actions: strs, context: { type: 'string', description: '主人原话里没有、你替他定的口径' }, skills: { ...strs, maxItems: SKILLS_MAX, description: SKILLS_HINT },
          refs: { ...REFS_PARAM, description: '工人做的步骤，同 dispatch_task 的 refs' },
          acceptance: { type: 'array', items: { type: 'object' }, description: '同 dispatch_task 的 acceptance' } }, required: ['key', 'title', 'expect'], additionalProperties: false } } },
        required: ['title', 'steps'], additionalProperties: false },
      execute: async (_id, args) => {
        const op = opOf('planwrite', 'plan', args);
        const p = z.strictObject({ plan_id: nonempty.optional(), title: nonempty, project: nonempty.optional(), reason: nonempty.optional(), apart_from: z.array(nonempty).optional(), steps: z.array(stepSchema).min(1) }).safeParse(args);
        if (!p.success) return done(op, 'plan', { ok: false, code: 'invalid_args', text: p.error.message });
        // 点名了模型档位的步骤，校验前等这几家的模型表。
        const named = new Set(p.data.steps.flatMap((s) => s.worker !== undefined && (s.model !== undefined || s.effort !== undefined) ? [s.worker] : []));
        await Promise.all([...named].map((w) => options.catalogs?.load(w)));
        const r = writePlan(ledger, op, turn, { ...(p.data.plan_id !== undefined && { planId: p.data.plan_id }), title: p.data.title, ...(p.data.project !== undefined && { project: p.data.project }), ...(p.data.reason !== undefined && { reason: p.data.reason }), steps: p.data.steps }, deps,
          // 改清单、清单和汇报叫醒的那几轮，不是主人新交代的活。
          p.data.plan_id !== undefined || turn.source === 'plan' || options.forTicket !== undefined ? undefined
            : (repos) => maybeSame({ ledger, dataDir: options.dataDir, deviceId: options.deviceId, srcEventIds: turn.srcEventIds, conv: options.conv }, { by: 'plan', title: p.data.title, text: [p.data.project, ...p.data.steps.flatMap((s) => [s.title, s.expect])], repos,
              known: [...p.data.apart_from ?? [], ...p.data.steps.flatMap((s) => s.refs ?? []).map((x) => x.ticket_id)], project: p.data.project }));
        if (!r.ok) return done(op, 'plan', r);
        options.changed(r.plan.id);
        const running = r.plan.steps.filter((s) => s.status === 'running').map((s) => `${s.key}（${s.bot?.name ?? s.worker ?? '工人未定'}，票 ${s.ticket_id}）`);
        return done(op, 'plan', { ok: true, ...(p.data.apart_from?.length && { apart_from: p.data.apart_from }), plan_id: r.plan.id, rev: r.plan.rev, status: r.plan.status, diff: r.diff, started: running,
          text: `清单「${r.plan.title}」第 ${r.plan.rev} 版已记下${running.length ? `，开工的：${running.join('、')}` : ''}。回话里说清改了什么、为什么。` });
      } },
    { name: 'judge_step', label: '判这一步', description: '清单的一步做完叫醒你时，看过产物再判：pass 交的对得上；redo 差一点，note 写要改什么（每步一次）；stop 做不下去或该主人定，note 是给主人的那句话。照返回的 next 接着做。',
      parameters: { type: 'object', properties: { plan_id: str, key: str, verdict: { type: 'string', enum: ['pass', 'redo', 'stop'] }, note: str }, required: ['plan_id', 'key', 'verdict'], additionalProperties: false },
      execute: async (_id, args) => {
        const op = opOf('judge', 'judge_step', args);
        // 这一轮重跑时同一个 op 已经判过：步骤不再是等判，照上次的结果答。
        const before = prior(op); if (before !== undefined) return result(before);
        const p = z.strictObject({ plan_id: nonempty, key: nonempty, verdict: z.enum(['pass', 'redo', 'stop']), note: nonempty.optional() }).safeParse(args);
        if (!p.success) return done(op, 'judge_step', { ok: false, code: 'invalid_args', text: p.error.message });
        const r = judgeStep(ledger, op, { planId: p.data.plan_id, key: p.data.key, verdict: p.data.verdict, ...(p.data.note !== undefined && { note: p.data.note }) }, deps);
        if (!r.ok) return done(op, 'judge_step', r);
        options.changed(r.plan.id);
        if (r.plan.status === 'done') options.deliver?.(finalFiles(ledger, r.plan.id));
        return done(op, 'judge_step', { ok: true, plan_id: r.plan.id, key: p.data.key, verdict: p.data.verdict, status: r.plan.status, next: r.next });
      } },
    { name: 'cancel_plan', label: '取消清单', description: '主人说整张清单不做了时调用：在跑的步骤请求停止，清单停下。asked 填他那句原话，一字不差。',
      parameters: { type: 'object', properties: { plan_id: str, asked: str }, required: ['plan_id', 'asked'], additionalProperties: false },
      execute: async (_id, args) => {
        const op = opOf('plancancel', 'cancel_plan', args);
        const p = z.strictObject({ plan_id: nonempty, asked: nonempty }).safeParse(args);
        if (!p.success) return done(op, 'cancel_plan', { ok: false, code: 'invalid_args', text: p.error.message });
        if (!ownerAsked(ledger, turn.id, p.data.asked, 2)) return done(op, 'cancel_plan', { ok: false, code: 'asked_not_found', text: 'asked 里这句在主人这件事说过的话里找不到。照他的原话一字不差地抄；他没说不做就别取消。只有一个字的也不算，请他说完整。' });
        const r = cancelPlan(ledger, deps.tickets, p.data.plan_id);
        if (!r.ok) return done(op, 'cancel_plan', r);
        options.changed(r.plan.id);
        return done(op, 'cancel_plan', { ok: true, plan_id: r.plan.id, status: r.plan.status, text: '已请求停下清单里在跑的步骤；工人确认退出前不能说已停止。' });
      } },
  ];
}
