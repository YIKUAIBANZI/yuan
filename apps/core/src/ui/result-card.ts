import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { TESTS_NOT_RUN_TEXT, type AgentFile, type DeliveryCheck, type DeliveryNote, type ResultCardResponse, type ResultRow } from '@yuan/shared';
import { plainTaskDir, workerName } from '../workers/task-dir.ts';
import { selectDeliverables } from '../workers/deliverables.ts';
import type { Ledger } from '../ledger/db.ts';
import { checkLines, type VerifyReport } from '../verify/index.ts';
import { LEVEL_NAMES } from '../workers/verify-level.ts';

// 结果卡生成器（D57、ADR-051）：只读账本和 git，不写任何表，不调模型。
// 每行都带依据（来源 + 原始值）；证明不了的不写；工人自己说的（最后一条消息、worker_claim）一律不作依据。

/** git 读取：失败或超时返回 null，调用方据此不写那一行。 */
export type GitRead = (cwd: string, args: string[], timeoutMs?: number) => string | null;

export const readGit: GitRead = (cwd, args, timeoutMs = 10_000) => {
  const result = spawnSync('git', ['-c', 'core.fsmonitor=false', ...args], {
    cwd, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 1024 * 1024,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, LANG: 'C.UTF-8', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' },
  });
  if (result.error || result.status !== 0) return null;
  return result.stdout.trim();
};

const FLAGS = ['--no-ext-diff', '--no-textconv', '--ignore-submodules=all'];
const lines = (text: string, max: number) => { const all = text.split('\n').filter(l => l !== ''); return all.length > max ? [...all.slice(0, max), `…另有 ${all.length - max} 行`].join('\n') : all.join('\n'); };
const clip = (text: string, max = 160) => text.length > max ? `${text.slice(0, max)}…` : text;
const json = <T>(text: string): T | null => { try { return JSON.parse(text) as T; } catch { return null; } };
const within = (root: string, path: string) => { const rel = relative(root, resolve(root, path)); return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`)); };

type ToolCall = { kind?: unknown; name?: unknown; title?: unknown; rawInput?: Record<string, unknown>; locations?: { path?: unknown }[] };
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
/** 工人写入事件涉及的路径；不是写入返回 null。 */
function writePaths(call: ToolCall): string[] | null {
  if (call.kind !== 'edit' && !(typeof call.name === 'string' && WRITE_TOOLS.has(call.name))) return null;
  const paths = new Set<string>();
  for (const l of call.locations ?? []) if (typeof l?.path === 'string') paths.add(l.path);
  for (const key of ['file_path', 'path', 'notebook_path']) { const v = call.rawInput?.[key]; if (typeof v === 'string') paths.add(v); }
  return [...paths];
}
function describeRequest(request: unknown): string {
  const call = (request as { toolCall?: ToolCall } | null)?.toolCall;
  const input = call?.rawInput;
  const value = input?.command ?? input?.file_path ?? input?.url ?? call?.title;
  return clip(typeof value === 'string' ? value : '（请求内容读不出）');
}

/** 元看交付记下的提醒，取这张票最后一次；没看过就是空。 */
function judgeNotes(ledger: Ledger, id: string): DeliveryNote[] {
  const row = ledger.db.prepare("SELECT e.payload FROM worker_events e JOIN assignments a ON a.id=e.assignment_id WHERE a.ticket_id=? AND e.kind='judge' ORDER BY e.id DESC LIMIT 1").get(id) as { payload: string } | undefined;
  return row ? (JSON.parse(row.payload) as { notes: DeliveryNote[] }).notes : [];
}

export function resultCard(ledger: Ledger, id: string, git: GitRead = readGit): ResultCardResponse | null {
  const db = ledger.db;
  const ticket = db.prepare('SELECT id,mandate FROM tickets WHERE id=?').get(id) as { id: string; mandate: string } | undefined;
  if (!ticket) return null;
  if (plainTaskDir(ticket.mandate) !== null) return plainCard(ledger, id);
  const mandate = json<{ repo?: unknown; tests_not_run?: unknown; tests_not_run_reason?: unknown }>(ticket.mandate) ?? {};
  const repo = typeof mandate.repo === 'string' ? mandate.repo : null;
  const session = db.prepare('SELECT s.cwd,s.branch,s.baseline FROM assignments a JOIN sessions s ON s.id=a.session_id WHERE a.ticket_id=? ORDER BY a.rowid DESC LIMIT 1').get(id) as { cwd: string | null; branch: string | null; baseline: string | null } | undefined;
  const rows: ResultRow[] = [];
  const branchKnown = repo !== null && existsSync(repo) && !!session?.branch && !!session.baseline
    && git(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${session.branch}`]) !== null;

  if (branchKnown && repo && session?.branch && session.baseline) {
    const { branch, baseline } = session; const range = `${baseline.slice(0, 7)}..${branch}`;
    const short = git(repo, ['diff', ...FLAGS, '--shortstat', baseline, branch, '--']);
    const stat = git(repo, ['diff', ...FLAGS, '--stat', baseline, branch, '--']);
    if (short !== null && stat !== null) {
      const n = Number(/(\d+) files? changed/.exec(short)?.[1] ?? 0);
      const plus = Number(/(\d+) insertions?/.exec(short)?.[1] ?? 0); const minus = Number(/(\d+) deletions?/.exec(short)?.[1] ?? 0);
      rows.push(n > 0
        ? { id: 'files', kind: 'did', text: `改了 ${n} 个文件，+${plus} −${minus}`, source: `git diff --stat ${range}`, evidence: lines(stat, 40) }
        : { id: 'files', kind: 'no', text: '没有改文件', source: `git diff --stat ${range}`, evidence: '（没有差异）' });
    }
    const count = git(repo, ['rev-list', '--count', `${baseline}..${branch}`]);
    const log = git(repo, ['log', '--no-decorate', '--format=%h  %s', `${baseline}..${branch}`, '--']);
    if (count !== null && log !== null && /^\d+$/.test(count)) {
      rows.push(Number(count) > 0
        ? { id: 'commits', kind: 'did', text: `提交 ${count} 次`, source: `git log ${range}`, evidence: lines(log, 20) }
        : { id: 'commits', kind: 'no', text: '没有提交', source: `git log ${range}`, evidence: '（没有新提交）' });
    }
    // 推送：没有远端直接写；有远端逐个 ls-remote，任何一个查询失败或超时就整行不写。
    const remotes = git(repo, ['remote']);
    if (remotes !== null) {
      const names = remotes.split('\n').filter(Boolean);
      const rejected = (db.prepare("SELECT detail,decided_at FROM approvals WHERE ticket_id=? AND status='denied' ORDER BY rowid").all(id) as { detail: string; decided_at: string | null }[])
        .filter(r => json<{ action?: unknown }>(r.detail)?.action === 'push').map(r => `推送请求被你拒绝 · approvals · ${r.decided_at ?? '时间缺失'}`);
      if (names.length === 0) rows.push({ id: 'push', kind: 'no', text: '没有推送（仓库没有远端）', source: 'git remote', evidence: ['（没有远端）', ...rejected].join('\n') });
      else {
        const found = names.map(name => ({ name, out: git(repo, ['ls-remote', '--heads', name, `refs/heads/${branch}`], 5000) }));
        if (found.every(f => f.out !== null)) {
          const pushed = found.filter(f => f.out);
          rows.push(pushed.length > 0
            ? { id: 'push', kind: 'did', text: '推送了', source: `git ls-remote ${pushed.map(f => f.name).join(' ')}`, evidence: pushed.map(f => `${f.name} · ${f.out}`).join('\n') }
            : { id: 'push', kind: 'no', text: '没有推送', source: `git ls-remote ${names.join(' ')}`, evidence: [`refs/heads/${branch} 在 ${names.join('、')} 上不存在`, ...rejected].join('\n') });
        }
      }
    }
  }
  // 任务目录里还有没提交的改动：只在 worktree 还在时能证明。
  if (session?.cwd && existsSync(session.cwd)) {
    const status = git(session.cwd, ['status', '--porcelain', '--untracked-files=all']);
    if (status) rows.push({ id: 'uncommitted', kind: 'no', text: `有 ${status.split('\n').length} 个文件改了没提交`, source: 'git status --porcelain（任务目录）', evidence: lines(status, 20) });
  }

  const denied = db.prepare("SELECT detail,decided_at FROM approvals WHERE ticket_id=? AND status='denied' ORDER BY rowid").all(id) as { detail: string; decided_at: string | null }[];
  const events = db.prepare("SELECT e.kind,e.payload FROM worker_events e JOIN assignments a ON a.id=e.assignment_id WHERE a.ticket_id=? AND e.kind IN ('tool_call','permission_denied','init_verified') ORDER BY e.id").all(id) as { kind: string; payload: string }[];
  // 开关关着跑的任务不在沙盒里，不能拿沙盒当证据；早于开关的记录没有这个字段，都在沙盒里。
  const sandboxed = !events.some(e => e.kind === 'init_verified' && json<{ sandbox?: unknown }>(e.payload)?.sandbox === false);
  // 只在任务目录写过：有写入、路径全在 worktree 内、没有任何被拦的动作。越界被拦时改由"被拦下"一行列出。
  const writes = events.filter(e => e.kind === 'tool_call').map(e => writePaths(json<ToolCall>(e.payload) ?? {})).filter((p): p is string[] => p !== null);
  const cwd = session?.cwd;
  if (cwd && writes.length > 0 && denied.length === 0 && !events.some(e => e.kind === 'permission_denied') && writes.every(p => p.length > 0 && p.every(path => within(cwd, path))))
    rows.push({ id: 'scope', kind: 'did', text: '只在任务目录里写过文件', source: '账本 · worker_events 写入记录', evidence: `${writes.length} 次写入，全部在 ${cwd} 之内${sandboxed ? '\nBash 在沙盒里只开任务目录写权限' : ''}` });
  if (denied.length > 0) {
    const evidence = denied.map(r => {
      const d = json<{ request?: unknown; reason?: unknown; action?: unknown; text?: unknown }>(r.detail) ?? {};
      const who = typeof d.action === 'string' ? '你拒绝' : `规则拦下：${typeof d.reason === 'string' ? clip(d.reason, 80) : '原因缺失'}`;
      // 外部工具的卡没有 request，工具名和参数在 text 里。
      return `${d.request === undefined && typeof d.text === 'string' ? clip(d.text) : describeRequest(d.request)} · ${who} · ${r.decided_at ?? '时间缺失'}`;
    });
    rows.push({ id: 'denied', kind: 'no', text: `${denied.length} 个动作被拦下`, source: '账本 · approvals（status=denied）', evidence: lines(evidence.join('\n'), 20) });
  }

  // 测试：只认 core 核实时写进 inbound 的事实，或 Mandate 里没跑的原因。
  const inbound = db.prepare("SELECT body FROM inbound WHERE ticket_id=? AND source='worker' ORDER BY rowid DESC").all(id) as { body: string }[];
  const facts = inbound.map(r => json<{ report_managed?: unknown; verification?: unknown; test_result?: unknown; test_output_tail?: unknown }>(r.body)).find(f => f?.report_managed === true);
  const verdict = Array.isArray(facts?.verification) ? (facts.verification as { criterion?: unknown; status?: unknown; reason?: unknown }[]).find(v => v?.criterion === 'tests_pass') : undefined;
  if (verdict) {
    const tail = typeof facts?.test_output_tail === 'string' && facts.test_output_tail ? `\n${lines(facts.test_output_tail, 8)}` : '';
    const raw = `tests_pass · ${String(verdict.status)} · ${typeof verdict.reason === 'string' ? verdict.reason : ''}${tail}`;
    const source = '账本 · inbound 核实事实（verification）';
    if (verdict.status === 'pass') rows.push({ id: 'tests', kind: 'did', text: '测试通过', source, evidence: raw });
    else if (verdict.status === 'fail') rows.push({ id: 'tests', kind: 'no', text: '测试没通过', source, evidence: raw });
    else rows.push({ id: 'tests', kind: 'no', text: `测试没跑：${typeof verdict.reason === 'string' ? clip(verdict.reason, 40) : '原因缺失'}`, source, evidence: raw });
  } else if (mandate.tests_not_run === 'repo_unconfigured' || mandate.tests_not_run === 'repo_exempt') {
    // 和汇报、元转述的是同一句，Banz 在两处看到的字一样。
    const text = mandate.tests_not_run === 'repo_exempt' ? `核实没跑测试（仓库豁免${typeof mandate.tests_not_run_reason === 'string' ? `：${clip(mandate.tests_not_run_reason, 40)}` : ''}）` : TESTS_NOT_RUN_TEXT;
    rows.push({ id: 'tests', kind: 'no', text, source: '账本 · tickets 测试豁免记录', evidence: `tests_not_run: ${mandate.tests_not_run}` });
  }

  // 验收逐条：只认 core 核实后写的 verify 事件，取最后一次。
  const verify = db.prepare("SELECT e.payload FROM worker_events e JOIN assignments a ON a.id=e.assignment_id WHERE a.ticket_id=? AND e.kind='verify' ORDER BY e.id DESC LIMIT 1").get(id) as { payload: string } | undefined;
  if (verify) {
    const report = JSON.parse(verify.payload) as VerifyReport;
    // 按哪一级核实、为什么判这一级，放在验收这一行里：级别进标题，判级理由放证据最上面。
    const level = report.level;
    const source = '账本 · worker_events（verify）'; const evidence = [...(level ? [level.summary, ...level.reasons] : []), ...checkLines({ checks: report.checks, tamper: [] })].join('\n');
    const failed = report.checks.filter(c => c.status === 'fail').length;
    // 没有规则表的仓库没开分级，不在标题上挂级别。
    const tag = level?.source === 'repo' ? `L${level.level} ${LEVEL_NAMES[level.level]}` : '';
    if (report.verdict === 'pass') rows.push({ id: 'verify', kind: 'did', text: `验收全过（${report.checks.filter(c => c.status === 'pass').length} 条${tag ? `，${tag}` : ''}）`, source, evidence });
    else rows.push({ id: 'verify', kind: 'no', text: `${report.verdict === 'fail' ? `验收没过 ${failed} 条` : '验收存疑'}${tag ? `（${tag}）` : ''}`, source, evidence });
    const edits = report.test_edits;
    if (report.tamper.length) rows.push({ id: 'tamper', kind: 'no', text: `删改了已有测试 ${report.tamper.length} 个`, source, evidence: [...report.tamper, ...(edits && !edits.fits ? [`元看了，和任务对不上：${edits.reason}`] : [])].join('\n') });
    else if (edits?.fits) rows.push({ id: 'tamper', kind: 'did', text: `改了旧测试 ${edits.files.length} 个，元看过和任务对得上`, source, evidence: [...edits.files, `元看过：${edits.reason}`].join('\n') });
  }

  const span = db.prepare('SELECT (SELECT started_at FROM assignments WHERE ticket_id=? ORDER BY rowid LIMIT 1) AS started_at, (SELECT ended_at FROM assignments WHERE ticket_id=? ORDER BY rowid DESC LIMIT 1) AS ended_at').get(id, id) as { started_at: string | null; ended_at: string | null };
  const elapsed_ms = span.started_at && span.ended_at ? Date.parse(span.ended_at) - Date.parse(span.started_at) : null;
  const did = rows.filter(r => r.kind === 'did'); const not = rows.filter(r => r.kind === 'no');
  // 主流任务行的结论：从这几行拼，不取模型文字；"只在任务目录"太长不进结论。
  const summary = rows.filter(r => r.id !== 'scope').map(r => r.text).join('；');
  return { id, did, not, summary, judge: judgeNotes(ledger, id), elapsed_ms, ...folderOf(ledger, id) };
}

const IMAGE = /\.(?:png|jpe?g|gif|webp|svg)$/i;

/** 没仓库的任务：三格是产物、用时、工人；工人说的原样放 worker_said，不进 did/not。 */
function plainCard(ledger: Ledger, id: string): ResultCardResponse {
  const db = ledger.db;
  const artifacts = db.prepare('SELECT * FROM agent_files WHERE ticket_id=? ORDER BY rowid').all(id) as AgentFile[];
  const span = db.prepare('SELECT (SELECT started_at FROM assignments WHERE ticket_id=? ORDER BY rowid LIMIT 1) AS started_at, (SELECT ended_at FROM assignments WHERE ticket_id=? ORDER BY rowid DESC LIMIT 1) AS ended_at, (SELECT worker FROM assignments WHERE ticket_id=? ORDER BY rowid DESC LIMIT 1) AS worker').get(id, id, id) as { started_at: string | null; ended_at: string | null; worker: string | null };
  const done = db.prepare("SELECT json_extract(body,'$.worker_said') AS said FROM inbound WHERE ticket_id=? AND source='worker' AND json_extract(body,'$.outcome')='done' ORDER BY rowid DESC LIMIT 1").get(id) as { said: string | null } | undefined;
  const elapsed_ms = span.started_at && span.ended_at ? Date.parse(span.ended_at) - Date.parse(span.started_at) : null;
  // 每轮交活都可能标关键交付物，合起来算；一轮都没标才按文档挑。
  const rounds = (db.prepare("SELECT body FROM inbound WHERE ticket_id=? AND source='worker' AND json_extract(body,'$.outcome')='done' ORDER BY rowid").all(id) as { body: string }[])
    .map(r => JSON.parse(r.body) as { deliverables?: string[]; deliverables_marked?: boolean; task_dir?: string; delivery?: DeliveryCheck[] });
  const marked = rounds.some(r => r.deliverables) ? rounds.flatMap(r => r.deliverables ?? []) : undefined;
  // 归档了的文档不列，到设置 → 归档里恢复。
  const archived = new Set((db.prepare('SELECT id FROM agent_files WHERE ticket_id=? AND archived_at IS NOT NULL').all(id) as { id: string }[]).map(r => r.id));
  // 工人一轮都没亲手标时，任务目录顶层的图也算：画图的活，图就是成品，看板上缩略卡直接看得到。
  // （runner 记的 deliverables 是筛过的结果，标没标看 deliverables_marked。）
  const root = rounds.at(-1)?.task_dir;
  const picked = new Set(selectDeliverables(artifacts, marked, root).map(f => f.id));
  const pictures = !rounds.some(r => r.deliverables_marked) ? artifacts.filter(f => IMAGE.test(f.name) && !(root ? relative(root, f.path) : f.rel_path ?? f.name).includes('/')) : [];
  const docs = artifacts.filter(f => (picked.has(f.id) || pictures.includes(f)) && !archived.has(f.id));
  return {
    id, did: [], not: [], judge: judgeNotes(ledger, id),
    summary: artifacts.length ? `交了 ${artifacts.length} 个文件` : '没有产物',
    plain: { artifacts, docs, started_at: span.started_at, ended_at: span.ended_at, elapsed_ms, worker: workerName(ledger, span.worker ?? ''), worker_said: done?.said ?? null, checks: rounds.at(-1)?.delivery ?? [] },
    ...folderOf(ledger, id),
  };
}

/** 工人干活的目录（任务目录或 worktree）还在就给；看板上一个钮打开它，不逐个列文件。 */
export function folderOf(ledger: Ledger, id: string): { folder?: string } {
  const row = ledger.db.prepare('SELECT s.cwd FROM assignments a JOIN sessions s ON s.id=a.session_id WHERE a.ticket_id=? ORDER BY a.rowid DESC LIMIT 1').get(id) as { cwd: string | null } | undefined;
  return row?.cwd && existsSync(row.cwd) ? { folder: row.cwd } : {};
}
