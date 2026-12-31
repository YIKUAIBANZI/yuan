import { selectDeliverables } from '../workers/deliverables.ts';
import { TESTS_NOT_RUN_TEXT, type DeliveryCheck } from '@yuan/shared';
import { estimateTokens } from '../memory/inject.ts';
import type { Ledger } from './db.ts';
import { doubtLines, type CheckResult, type TestEdits } from '../verify/index.ts';

export const workerClaim = (text: string) => ({ text, note: '工人自述，未核实' });

// 只去掉紧贴完整内层文案的重复外壳，保留原因中的括号和其他说明；账本里的旧措辞读出来换成现行的。
export function normalizeTestsNotRunText(text: string): string {
  const prefix = '未跑测试（'; let cursor = 0;
  for (;;) {
    const start = text.indexOf(prefix + prefix, cursor);
    if (start < 0) return text.replaceAll('未跑测试（仓库未配置）', TESTS_NOT_RUN_TEXT);
    let depth = 1; let end = start + prefix.length * 2;
    while (end < text.length && depth) {
      if (text[end] === '（') depth++;
      if (text[end] === '）') depth--;
      end++;
    }
    if (!depth && text[end] === '）') {
      text = text.slice(0, start) + text.slice(start + prefix.length, end) + text.slice(end + 1);
      cursor = start;
    } else cursor = start + prefix.length;
  }
}

// 旧流水只作上下文投影，不改落盘记录；最终消息永不冒充 core 的核实事实。
export function labelWorkerResult(text: string): string {
  try {
    const data = JSON.parse(text) as Record<string, unknown>;
    if (!data || typeof data !== 'object' || Array.isArray(data)) return text;
    const originalTestsNotRun = data.tests_not_run;
    if (typeof data.tests_not_run === 'string') data.tests_not_run = normalizeTestsNotRunText(data.tests_not_run);
    if (typeof data.last_message !== 'string') return data.tests_not_run === originalTestsNotRun ? text : JSON.stringify(data);
    const { last_message, ...facts } = data;
    return JSON.stringify({ ...facts, worker_claim: workerClaim(last_message) });
  } catch { return text; }
}

export function taskWorkerResult(ledger: Ledger, ticketId: string): Record<string, unknown> {
  const row = ledger.db.prepare("SELECT body FROM inbound WHERE source='worker' AND ticket_id=? ORDER BY rowid DESC LIMIT 1").get(ticketId) as { body: string } | undefined;
  let claim: unknown;
  if (row) {
    try { claim = (JSON.parse(labelWorkerResult(row.body)) as Record<string, unknown>).worker_claim; } catch { /* 无法解析时不把原文提升为事实。 */ }
  }
  const denied = ledger.db.prepare("SELECT action,detail FROM approvals WHERE ticket_id=? AND status='denied' ORDER BY rowid").all(ticketId);
  const pending = ledger.db.prepare("SELECT action,detail FROM approvals WHERE ticket_id=? AND status='pending' ORDER BY rowid").all(ticketId);
  return { ...(claim !== undefined && { worker_claim: claim }), denied_actions: denied, pending_approvals: pending };
}

export const DIGEST_TOKENS = 1_500;
const CLAIM_TOKENS = 1_200;
const CHECKED_MAX = 6;
const OMIT = '\n…略…\n';
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff00-\uffef]/u;
const cost = (c: string) => CJK.test(c) ? 1 : 0.25;

/** 超过上限留开头六成和结尾四成，中间写「…略…」。 */
function clip(text: string, max: number): string {
  if (estimateTokens(text) <= max) return text;
  const chars = [...text];
  const take = (list: string[], budget: number) => { let n = 0; let used = 0; while (n < list.length && used + cost(list[n] as string) <= budget) used += cost(list[n++] as string); return n; };
  const pool = max - 8;
  const head = take(chars, pool * 0.6);
  const tail = take([...chars].reverse(), pool * 0.4);
  return chars.slice(0, head).join('') + OMIT + chars.slice(chars.length - tail).join('');
}

// 没仓库的票只查打不打得开，没人核实内容，不能说成完成了。
export const endedLabel = (outcome: string | null, plain: boolean) => outcome === 'done' ? (plain ? '已交付，内容没核实' : '已完成') : outcome === 'cancelled' ? '已确认停止' : outcome === 'failed' ? '失败' : '已结束，未核实完成';
const STATUS_LABEL: Record<string, string> = { open: '待开工', running: '进行中', waiting_user: '等主人' };
export const liveLabel = (status: string, paused: unknown): string => paused ? '暂停着' : STATUS_LABEL[status] ?? status;
const CHECK_LABEL: Record<string, string> = { pass: '通过', fail: '没过', skipped: '跳过' };

type Facts = {
  ticket_id?: string; task_dir?: string; status?: string; outcome?: string | null; verdict?: string; verification?: { criterion: string; status: string; reason?: string }[];
  diff_stat?: string; artifacts?: { name: string; path: string }[]; deliverables?: string[]; denied_actions?: { action: string; detail?: string }[]; pending_approvals?: { action: string; detail?: string }[];
  blocked_actions?: { action: string; attempted: boolean }[]; tests_not_run?: string; test_output_tail?: string; worker_claim?: { text?: string }; result?: string; executed_actions?: string[];
  checks?: CheckResult[]; tamper?: string[]; test_edits?: TestEdits; delivery?: DeliveryCheck[]; refs_touched?: string[]; redo_failed?: string; choices?: string[];
};

/** 工人自己标的没验的那几行，只留内容。 */
export const uncheckedLines = (text: string): string[] => [...text.matchAll(/^\s*[-*+] \[ \] +(.+)$/gm)].map(m => (m[1] as string).trim());

/** 回报 JSON → 进前台上下文的那段文本。状态和结果用账本此刻的，不用回报里那一刻的。 */
export function resultDigest(body: string, now?: { status: string; outcome: string | null; title?: string; paused?: unknown }): string {
  let facts: Facts;
  try {
    const data: unknown = JSON.parse(labelWorkerResult(body));
    if (!data || typeof data !== 'object' || Array.isArray(data)) return clip(body, DIGEST_TOKENS);
    facts = data as Facts;
  } catch { return clip(body, DIGEST_TOKENS); }
  const status = now?.status ?? facts.status; const outcome = now ? now.outcome : facts.outcome ?? null;
  const state = status === 'ended' || (!now && outcome) ? endedLabel(outcome, facts.task_dir !== undefined) : status ? liveLabel(status, now?.paused) : '';
  const lines: string[] = [[`任务 ${facts.ticket_id ?? ''}${now?.title ? `「${now.title.replace(/\s+/g, ' ')}」` : ''}`.trim(), state].filter(Boolean).join('：') + (facts.verdict ? `（核验结论：${facts.verdict}）` : '')];
  // 没开成工、核验拒绝这类失败，原因只在 result 里；不带上，元只知道「失败」，没法跟主人说是哪儿坏的。
  if (outcome === 'failed' && facts.result) lines.push(`失败原因：${facts.result}`);
  const checks = facts.verification ?? [];
  if (checks.length) lines.push('逐条核验：' + checks.map(v => `${v.criterion}${CHECK_LABEL[v.status] ?? v.status}${v.status !== 'pass' && v.reason ? `（${v.reason}）` : ''}`).join('；'));
  const doubt = doubtLines(facts);
  if (doubt.length) lines.push(`存疑：${doubt.join('；')}`);
  if (facts.test_edits?.fits) lines.push(`改了旧测试：${facts.test_edits.files.join('、')}（元看过：${facts.test_edits.reason}）`);
  if (facts.diff_stat) {
    const stat = facts.diff_stat.trim().split('\n');
    const files = stat.filter(l => l.includes(' | ')).map(l => l.split(' | ')[0]?.trim()).slice(0, 10);
    const summary = stat.at(-1)?.includes('changed') ? stat.at(-1)?.trim() : null;
    lines.push('改动：' + (summary || files.length ? [summary, files.length ? `文件 ${files.join('、')}` : ''].filter(Boolean).join('；') : facts.diff_stat.trim()));
  }
  if (facts.artifacts?.length) {
    const files = selectDeliverables(facts.artifacts, facts.deliverables, facts.task_dir);
    if (files.length) lines.push('产物：' + files.map(a => a.name).join('、'));
    if (files.length < facts.artifacts.length) lines.push(`其余 ${facts.artifacts.length - files.length} 个文件在对应任务详情查看。`);
  }
  const checked = (facts.delivery ?? []).filter(c => c.status !== 'fail'); const faulty = (facts.delivery ?? []).filter(c => c.status === 'fail');
  if (checked.length) lines.push(`core 查过：${checked.slice(0, CHECKED_MAX).map(c => `${c.target} ${c.text}`).join('；')}${checked.length > CHECKED_MAX ? `；等 ${checked.length} 处` : ''}${checked.some(c => c.text.includes('没法判断')) ? '（没法判断的多是网站挡机器，不是毛病，不用跟主人提）' : ''}`);
  if (faulty.length) lines.push(`没过：${faulty.map(c => `${c.target} ${c.text}`).join('；')}`);
  if (facts.refs_touched) lines.push(...facts.refs_touched);
  if (facts.redo_failed) lines.push(`让工人改的那一轮没做完：${facts.redo_failed}`);
  // 详情是整份权限请求：只带动作类别和 core 给的理由，原始请求留在账本。
  const actions = (list: { action: string; detail?: string }[] | undefined) => (list ?? []).map(a => {
    const d = JSON.parse(a.detail ?? '{}') as { action?: string; categories?: string[]; reason?: string };
    const what = d.action ?? d.categories?.join('、') ?? '权限请求';
    return d.reason ? `${what}（${d.reason}）` : what;
  }).join('；');
  if (facts.denied_actions?.length) lines.push('被拒的动作：' + actions(facts.denied_actions));
  if (facts.pending_approvals?.length) lines.push('等批的动作：' + actions(facts.pending_approvals));
  if (facts.executed_actions?.length) lines.push('你批准后 core 已执行：' + facts.executed_actions.join('、'));
  if (facts.tests_not_run) lines.push(facts.tests_not_run);
  const failed = (facts.verdict && facts.verdict !== 'pass') || checks.some(v => v.status !== 'pass');
  if (failed && facts.test_output_tail?.trim()) lines.push('测试输出（最后 40 行）：\n' + facts.test_output_tail.trimEnd().split('\n').slice(-40).join('\n'));
  if (facts.choices?.length) lines.push(`工人先定下的选择：${facts.choices.join('；').replace(/\s+/g, ' ')}`);
  const said = facts.worker_claim?.text?.trim();
  const roomLeft = () => Math.min(CLAIM_TOKENS, DIGEST_TOKENS - estimateTokens(lines.join('\n')) - 12);
  // 交代太长要从中间截时，没验的先单独拿出来。
  const unchecked = said && estimateTokens(said) > roomLeft() ? uncheckedLines(said) : [];
  if (unchecked.length) lines.push(`工人没验的：${unchecked.join('；')}`);
  const head = lines.join('\n');
  const room = roomLeft();
  const out = said && room > 0 ? `${head}\n工人说（未核实）：\n${clip(said, room)}` : head;
  return clip(out, DIGEST_TOKENS);
}
