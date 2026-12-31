// 第 215 条：对 Banz 可见的 core 文本（汇报 / router 回复 / 任务条 / 收件箱说明）不出现内部词。
// 两层：①静态扫 apps/core/src 里所有含中文的字符串和模板字面量；②把每个动作键名代进所有拼装措辞的函数再扫一遍。
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';
import type { ReportTask, Steer } from '@yuan/shared';
import { ACTION_CATEGORIES, actionLabel } from '@yuan/shared';
import { planReport, statusText } from '../src/ledger/reports.ts';
import { steerWording } from '../src/ledger/steers.ts';
import { slashed } from '../src/platform/paths.ts';

const BANNED = /(?<![A-Za-z_])(M3|M4|M5|Mandate|push|done|end)(?![A-Za-z_])/i;
const CJK = /[一-鿿]/;
// 只给模型或工人看、或是 SQL，不进 Banz 可见文本。新增一条要写明理由。
const WORKER_ONLY: readonly [file: string, marker: string][] = [
  ['agent/delegate.ts', '你是元，只根据 D50 为工人代答'], // 代答模型的系统提示
  ['workers/run/prompt.ts', '仍受原 Mandate 约束，不扩张任何权限'], // 发给工人的补充
  ['workers/brief.ts', '原 Mandate（数据）'], // 工人任务书的段标题
  ['workers/run/prompt.ts', '固定规矩：开工前先读'], // 工人开工提示里的 push 规矩
  ['agent/tools/recents.ts', 'close 要带 how（done 或 dropped）'], // jot 参数不对时回给模型的话，done 是参数值
  ['agent/tools/recents.ts', 'close 的 how 为 done 或 dropped'], // jot 的工具说明，只给模型看
  ['recents/notifications.ts', 'SELECT s.id,s.recent_id'], // SQL
  ['memory/ranked-search.ts', 'SELECT id,title,goal,status'], // SQL
  ['computer/server.ts', 'home end pageup pagedown'], // key 的工具说明，只给模型看，end 是键名
];
const SRC = join(import.meta.dirname, '../src');
function* files(dir: string): Generator<string> {
  for (const n of readdirSync(dir)) { const p = join(dir, n); if (statSync(p).isDirectory()) yield* files(p); else if (p.endsWith('.ts')) yield p; }
}
function literals(file: string): { line: number; text: string }[] {
  const sf = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true); const out: { line: number; text: string }[] = [];
  const visit = (n: ts.Node): void => {
    let text: string | undefined;
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) text = n.text;
    else if (ts.isTemplateExpression(n)) text = n.head.text + n.templateSpans.map(s => '${}' + s.literal.text).join('');
    if (text !== undefined && CJK.test(text)) out.push({ line: sf.getLineAndCharacterOfPosition(n.getStart()).line + 1, text });
    ts.forEachChild(n, visit);
  };
  visit(sf); return out;
}

it('静态：core 源码里含中文的字面量 0 命中内部词（白名单只放工人/模型提示和 SQL）', () => {
  const hits: string[] = []; const usedAllow = new Set<string>(); let scanned = 0;
  for (const f of files(SRC)) for (const { line, text } of literals(f)) {
    scanned++;
    if (!BANNED.test(text)) continue;
    const rel = slashed(f.slice(SRC.length + 1)); const allow = WORKER_ONLY.find(([af, m]) => af === rel && text.includes(m));
    if (allow) usedAllow.add(allow.join('|')); else hits.push(`${rel}:${line} ${text.slice(0, 80)}`);
  }
  expect(scanned).toBeGreaterThan(200); // 扫不到东西就算失败
  expect(hits).toEqual([]);
  expect([...usedAllow].sort()).toEqual(WORKER_ONLY.map(a => a.join('|')).sort()); // 白名单过期也要报
});

it('静态扫描能抓到反例（防止扫描本身失效）', () => {
  for (const bad of ['等你处理 push', 'M3 只能拒绝', '已结束，未核实为 done', '仍受原 Mandate 约束', '批准在 M5', 'outcome 是 end']) expect(BANNED.test(bad), bad).toBe(true);
  for (const ok of ['推送代码', 'pending 状态', 'endpoint 配置', 'sendMessage', '已结束，没核实是否完成']) expect(BANNED.test(ok), ok).toBe(false);
});

const ACTIONS = [...new Set([...ACTION_CATEGORIES, 'install_software', 'worker_permission', 'steer_action'])];
const base: ReportTask = { id: 'a', title: '接新接口', status: 'running', outcome: null, report_mode: 'phase' };
function variants(action: string): ReportTask[] {
  return [
    base, { ...base, status: 'open' }, { ...base, unknown: true }, { ...base, stopping: true },
    { ...base, denied_actions: [action] }, { ...base, user_denied_actions: [action] },
    { ...base, approval: action }, { ...base, approval: `${action}、merge` },
    { ...base, status: 'waiting_user', blocked_actions: [{ action, attempted: true }, { action, attempted: false }] },
    { ...base, status: 'waiting_user' }, { ...base, status: 'waiting_user', question_open: true }, { ...base, status: 'waiting_user', delegation_pending: true },
    ...(['done', 'end', 'failed', 'cancelled'] as const).map(outcome => ({ ...base, status: 'ended' as const, outcome })),
    { ...base, status: 'ended', outcome: 'done', tests_not_run: '未跑测试：没配置测试命令' },
  ];
}

it('动态：每个动作键名代进汇报措辞（单任务 + 多任务合报），0 命中', () => {
  const texts: string[] = [];
  for (const action of ACTIONS) {
    const vs = variants(action);
    for (const t of vs) texts.push(statusText(t));
    const many = vs.map((t, i) => ({ ...t, id: `t${i}`, title: `任务${i}` }));
    const text = planReport(many, many.map((t, i) => ({ id: i + 1, ticket_id: t.id, category: 'blocked' as const, at: 0 })), 0, 1)?.text;
    expect(text).toBeTruthy(); texts.push(text ?? '');
  }
  expect(texts.length).toBeGreaterThan(ACTIONS.length * 15);
  expect(texts.filter(t => BANNED.test(t))).toEqual([]);
});

it('动态：补一句各状态措辞、每个动作的中文名，0 命中', () => {
  const statuses: Steer['status'][] = ['recorded', 'cancelling', 'delivered', 'adopted', 'blocked', 'refused', 'dropped', 'failed'];
  const texts = statuses.flatMap(status => [steerWording({ status, reason: null }), steerWording({ status, reason: '投递结果未知' })]);
  for (const a of ACTIONS) { expect(actionLabel(a), a).not.toBe(a); texts.push(actionLabel(a)); }
  expect(texts.filter(t => BANNED.test(t))).toEqual([]);
});
