import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { COMPLETION_CRITERIA, type CompletionCriterion, type DeliveryCheck } from '@yuan/shared';
import type { CompletionEvidence } from '../workers/completion.ts';
import { criteriaOf, testFiles } from '../workers/completion.ts';
import { git } from '../workers/worktree.ts';
import type { TestEditsJudgement } from './test-edits.ts';

export const acceptanceSchema = z.array(z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('criterion'), name: z.enum(COMPLETION_CRITERIA) }),
  z.object({ kind: z.literal('command'), cmd: z.string().min(1), cwd: z.string().optional(), expectExit: z.number().int().optional() }),
  z.object({ kind: z.literal('files'), exist: z.array(z.string().min(1)).min(1) }),
]));
// 截图和 judge 从没跑过，派工时不再收；老票的账本里还有，读法留着。
export type AcceptanceCheck = z.infer<typeof acceptanceSchema>[number] | { kind: 'screenshot'; url: string; note: string } | { kind: 'judge'; rubric: string };
export type CheckResult = { check: AcceptanceCheck; status: 'pass' | 'fail' | 'skipped' | 'unknown'; reason: string; ms: number; tail?: string };
export type Verdict = 'pass' | 'fail' | 'unknown';
export type TestEdits = { files: string[] } & TestEditsJudgement;
export type VerifyReport = CompletionEvidence & { checks: CheckResult[]; tamper: string[]; test_edits?: TestEdits; verdict: Verdict };
export type RunResult = { exit: number | null; tail: string; timedOut: boolean };

export const defaultChecks = (criteria: CompletionCriterion[]): AcceptanceCheck[] => criteria.map((name) => ({ kind: 'criterion', name }));

// 票上的完成标准都要出现在报告里；acceptance 已点名的不重复。acceptance 在派工边界验过，这里直接信。
export function checksOf(ticket: { mandate: string; acceptance: string | null }): AcceptanceCheck[] {
  const given = ticket.acceptance ? JSON.parse(ticket.acceptance) as AcceptanceCheck[] : [];
  const named = new Set(given.flatMap((c) => c.kind === 'criterion' ? [c.name] : []));
  return [...defaultChecks(criteriaOf(ticket.mandate).filter((c) => !named.has(c))), ...given];
}
export const allowTestEditsOf = (mandate: string): boolean => (JSON.parse(mandate) as { allow_test_edits?: boolean }).allow_test_edits === true;

// 只列基线里已有、之后有原有行被删改（含整个删掉）的测试文件；只往里加用例是正常做法，不算。
// 删除行数取 git numstat，二进制记 "-" 也算删改；重命名按「删旧加新」算，旧路径记为篡改。
export function tamperedTests(cwd: string, baseline: string): string[] {
  const out = git(cwd, ['diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', '--no-renames', '--diff-filter=MD', '--numstat', '-z', `${baseline}..HEAD`, '--'], Number.MAX_SAFE_INTEGER, false);
  const touched = new Set(out.split('\0').filter(Boolean).flatMap((row) => { const [, , deleted, path] = /^(\S+)\t(\S+)\t(.*)$/s.exec(row) ?? []; return deleted !== '0' && path ? [path] : []; }));
  return testFiles(cwd, baseline).filter((p) => touched.has(p));
}

async function runCheck(check: AcceptanceCheck, input: { evidence: CompletionEvidence; cwd: string; run: (cmd: string, cwd: string) => Promise<RunResult> }): Promise<Omit<CheckResult, 'check' | 'ms'>> {
  switch (check.kind) {
    case 'criterion': {
      const v = input.evidence.verification.find((x) => x.criterion === check.name);
      if (!v) return { status: 'skipped', reason: `${check.name}: 没有核实结果` };
      return { status: v.status, reason: v.reason };
    }
    case 'command': {
      const r = await input.run(check.cmd, check.cwd ? join(input.cwd, check.cwd) : input.cwd);
      const want = check.expectExit ?? 0;
      // 超时说明不了对错，是没判成，交 Banz。
      if (r.timedOut) return { status: 'unknown', reason: '没判成：超时', tail: r.tail };
      return { status: r.exit === want ? 'pass' : 'fail', reason: r.exit === want ? `退出码 ${want}` : `退出码 ${r.exit}，要求 ${want}`, tail: r.tail };
    }
    case 'files': {
      const missing = check.exist.filter((p) => !existsSync(join(input.cwd, p)));
      return missing.length ? { status: 'fail', reason: `缺少 ${missing.join('、')}` } : { status: 'pass', reason: `${check.exist.length} 个文件都在` };
    }
    case 'screenshot': return { status: 'skipped', reason: '等浏览器环境' };
    case 'judge': return { status: 'skipped', reason: '等 judge 角色' };
  }
}

export async function verify(input: { checks: AcceptanceCheck[]; evidence: CompletionEvidence; cwd: string; baseline: string; allowTestEdits: boolean; run: (cmd: string, cwd: string) => Promise<RunResult>; judgeTestEdits?: (files: string[]) => Promise<TestEditsJudgement> }): Promise<VerifyReport> {
  const checks: CheckResult[] = [];
  for (const check of input.checks) {
    const t0 = Date.now();
    const r = await runCheck(check, input);
    checks.push({ check, ...r, ms: Date.now() - t0 });
  }
  // 已经判 fail 就不查篡改：结果不会因此变好，而核实失败时 git 可能已经读不了。
  const failed = checks.some((r) => r.check.kind !== 'judge' && r.status === 'fail');
  let tamper = input.allowTestEdits || failed ? [] : tamperedTests(input.cwd, input.baseline);
  let test_edits: TestEdits | undefined;
  // 只差改旧测试这一条时才请元判；判词对得上就当没改过，对不上照旧存疑。
  if (tamper.length && input.judgeTestEdits && verdict(checks, []) === 'pass') {
    // 没配模型、超时、答得不成形都只是没判成，按没判过存疑交 Banz，不让核实因此失败。
    const judged = await input.judgeTestEdits(tamper).catch(() => null);
    if (judged) { test_edits = { files: tamper, ...judged }; if (judged.fits) tamper = []; }
  }
  return { ...input.evidence, checks, tamper, ...(test_edits && { test_edits }), verdict: verdict(checks, tamper) };
}

// judge 只能往下拉：确定性 fail 永远是 fail；确定性全过而 judge fail 或有篡改，最多 unknown。
// 只有截图和 judge 是"环境还没有"才跳过；完成标准跳过等于没核实，算存疑。
export function verdict(results: CheckResult[], tamper: string[]): Verdict {
  const det = results.filter((r) => r.check.kind !== 'judge');
  if (det.some((r) => r.status === 'fail')) return 'fail';
  const judge = results.filter((r) => r.check.kind === 'judge');
  const unverified = results.some((r) => r.status === 'skipped' && r.check.kind !== 'screenshot' && r.check.kind !== 'judge');
  if (tamper.length || unverified || judge.some((r) => r.status === 'fail' || r.status === 'unknown') || det.some((r) => r.status === 'unknown')) return 'unknown';
  return 'pass';
}

const label = (c: AcceptanceCheck): string => c.kind === 'criterion' ? c.name : c.kind === 'command' ? `命令 ${c.cmd}` : c.kind === 'files' ? `文件 ${c.exist.join('、')}` : c.kind === 'screenshot' ? `截图 ${c.url}` : `评审 ${c.rubric.slice(0, 40)}`;
const word = { pass: '过', fail: '没过', skipped: '跳过', unknown: '存疑' } as const;

export function checkLines(report: Pick<VerifyReport, 'checks' | 'tamper' | 'test_edits'>): string[] {
  const lines = report.checks.map((r) => {
    const name = label(r.check);
    const reason = r.reason.replace(new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*[:：]\\s*`), '');
    // 「没证明：…」「没判成：…」本身就说清了为什么存疑，拿它当状态词。
    const said = r.status === 'unknown' ? /^(没证明|没判成)：/.exec(reason) : null;
    return said ? `${said[1]}  ${name}：${reason.slice(said[0].length)}` : `${word[r.status]}  ${name}：${reason}`;
  });
  const judged = report.test_edits && !report.test_edits.fits ? `（元看了，和任务对不上：${report.test_edits.reason}）` : '';
  if (report.tamper.length) lines.push(`删改了已有测试：${report.tamper.join('、')}${judged}`);
  return lines;
}

// 卡和结果文字只列没过的：没过、存疑、该核实却没核实的；截图和 judge 的跳过是环境没有，不列。没有验收报告的旧证据不列。
export function doubtLines(report: { checks?: CheckResult[]; tamper?: string[]; test_edits?: TestEdits }): string[] {
  if (!report.checks) return [];
  return checkLines({ checks: report.checks.filter((c) => c.status === 'fail' || c.status === 'unknown' || (c.status === 'skipped' && c.check.kind !== 'screenshot' && c.check.kind !== 'judge')), tamper: report.tamper ?? [], test_edits: report.test_edits });
}

const FAULTS_MAX = 3;
const FAULT_MAX = 60;
// 汇报里只说几个链接打不开，是哪几个在结果卡和摘要里看。
const brief = (c: DeliveryCheck): string => c.kind === 'links' ? c.text.split('：')[0] as string : c.text.length > FAULT_MAX ? `${c.text.slice(0, FAULT_MAX)}…` : c.text;
/** 没仓库的票交的东西查出的毛病，拼成接在「交付了」后面的那半句；没有就是空串。 */
export function deliveryFaults(checks: DeliveryCheck[]): string {
  const faults = checks.filter((c) => c.status === 'fail').map((c) => `${c.target} ${brief(c)}`);
  return [...faults.slice(0, FAULTS_MAX), ...(faults.length > FAULTS_MAX ? [`等 ${faults.length} 处`] : [])].join('；');
}
