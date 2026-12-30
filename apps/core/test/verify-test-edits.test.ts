import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { git } from '../src/workers/worktree.ts';
import { ownerWords, readTestEditsJudgement, testEditsDiff } from '../src/verify/test-edits.ts';
import { fixture } from './m3-fixture.ts';
import { planReport, statusText } from '../src/ledger/reports.ts';
import { resultDigest } from '../src/ledger/worker-results.ts';

it('读得出 fits 和 reason', () => {
  expect(readTestEditsJudgement({"fits":true,"reason":"任务要求改成 weekdays"})).toEqual({ fits: true, reason: '任务要求改成 weekdays' });
  expect(readTestEditsJudgement({"fits":false,"reason":"删了无关用例"})).toEqual({ fits: false, reason: '删了无关用例' });
});

it('不是那个形状或缺字段 → 抛', () => {
  expect(() => readTestEditsJudgement('对得上')).toThrow();
  expect(() => readTestEditsJudgement({"fits":true})).toThrow();
});

it('diff 超长时截断，末尾注明', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'yuan-te-')); git(cwd, ['init', '-q']); mkdirSync(join(cwd, 'test'));
  const commit = (m: string) => { git(cwd, ['add', '-A']); git(cwd, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', m]); };
  writeFileSync(join(cwd, 'test/a.test.js'), 'old\n'); commit('base'); const baseline = git(cwd, ['rev-parse', 'HEAD']).trim();
  writeFileSync(join(cwd, 'test/a.test.js'), 'short\n'); commit('short');
  const short = testEditsDiff(cwd, baseline, ['test/a.test.js']);
  expect(short).toContain('+short'); expect(short).not.toContain('已截断');
  writeFileSync(join(cwd, 'test/a.test.js'), `${'长'.repeat(30_000)}\n`); commit('long');
  const long = testEditsDiff(cwd, baseline, ['test/a.test.js']);
  expect(long.length).toBeLessThan(24_200); expect(long).toMatch(/后面已截断）$/);
});

it('ownerWords：任务书原话、主人补的话和他对提问的回答都带上，core 拼的句子不带', () => {
  const f = fixture();
  f.ledger.db.prepare('UPDATE tickets SET brief=? WHERE id=?').run(JSON.stringify({ owner: ['把 days 换成 weekdays'], context: '', preferences: '', taste: '', repoNotes: '', sops: [] }), f.ticket.id);
  const steer = (op: string, text: string) => f.ledger.db.prepare("INSERT INTO steers (id,ticket_id,source,text,status,created_at,op_id) VALUES (?,?,'card',?,'recorded','2026-11-30T00:00:00Z',?)").run(`s-${op}`, f.ticket.id, text, op);
  steer('steer-http-1', '主人后来补的话'); steer('question-answer:q1', '他对提问的回答'); steer('review:1', '核对意见那句'); steer('plan-resume:1', '续做拼的那句'); steer('delegate:1', '元代答的那句'); steer('delegate-overturn:1', '推翻代答的那句'); steer('inbox-retry:1', '卡片重试的那句');
  const words = ownerWords(f.ledger, f.ticket.id);
  expect(words).toContain('把 days 换成 weekdays'); expect(words).toContain('主人后来补的话'); expect(words).toContain('他对提问的回答');
  for (const no of ['元代答的那句', '推翻代答的那句', '卡片重试的那句', '核对意见那句', '续做拼的那句']) expect(words).not.toContain(no);
});

const task = { id: 't', title: '加减法', status: 'ended' as const, outcome: 'done' as const, report_mode: 'phase' as const };

it('汇报那一行：停在核实写明哪几条，没写就是笼统的卡住', () => {
  const waiting = { ...task, status: 'waiting_user' as const, outcome: null };
  expect(statusText({ ...waiting, stuck: ['删改了已有测试：test/a.test.ts（元看了，和任务对不上：删了无关用例）'] })).toBe('停在核实：删改了已有测试：test/a.test.ts（元看了，和任务对不上：删了无关用例），等你处理');
  expect(statusText(waiting)).toBe('卡住了：核实或运行受阻，等你处理');
});

it('汇报那一行：完成了但改了旧测试，列出文件，测试没跑的话接在后面', () => {
  expect(statusText({ ...task, test_edits: ['test/a.test.ts', 'test/b.test.ts'] })).toBe('完成了；改了旧测试 test/a.test.ts、test/b.test.ts');
  expect(statusText({ ...task, test_edits: ['test/a.test.ts'], tests_not_run: '核实没跑测试（仓库没有测试命令）' })).toBe('完成了；改了旧测试 test/a.test.ts；核实没跑测试（仓库没有测试命令）');
  expect(planReport([{ ...task, test_edits: ['test/a.test.ts'] }], [{ id: 1, ticket_id: 't', category: 'done', at: 0 }], 0, 1)?.text).toBe('1 个任务：加减法 完成了；改了旧测试 test/a.test.ts。');
});

const report = (over: Record<string, unknown>) => JSON.stringify({
  report_managed: true, ticket_id: 'tkt-a', assignment_id: 'asg-1', status: 'completed', outcome: null, verdict: 'unknown',
  verification: [{ criterion: 'tests', status: 'pass' }], diff_stat: '', denied_actions: [], pending_approvals: [], tests_not_run: '',
  worker_claim: { text: '做了', note: '工人自述，未核实' }, checks: [{ criterion: 'tests', status: 'pass' }], ...over });

it('摘要：元看了对不上 → 存疑；对得上 → 只写改了旧测试和理由，不算存疑', () => {
  const unfit = resultDigest(report({ tamper: ['test/a.test.ts'], test_edits: { files: ['test/a.test.ts'], fits: false, reason: '删了无关用例' } }));
  expect(unfit).toContain('存疑：删改了已有测试：test/a.test.ts（元看了，和任务对不上：删了无关用例）'); expect(unfit).not.toContain('改了旧测试：');
  const fit = resultDigest(report({ verdict: 'pass', tamper: [], test_edits: { files: ['test/a.test.ts', 'test/b.test.ts'], fits: true, reason: '任务要求换成 weekdays' } }));
  expect(fit).toContain('改了旧测试：test/a.test.ts、test/b.test.ts（元看过：任务要求换成 weekdays）'); expect(fit).not.toContain('存疑');
});
