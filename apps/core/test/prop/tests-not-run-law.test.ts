import { expect, it, test } from 'vitest';
import { testsNotRunText } from '@yuan/shared';
import { statusText } from '../../src/ledger/reports.ts';
import { resultDigest } from '../../src/ledger/worker-results.ts';
import { resultCard } from '../../src/ui/result-card.ts';
import { fixture } from '../m3-fixture.ts';
import { everyOne, product } from './kit.ts';

/** 同一张没跑测试的票：结果卡那一行、汇报、元读到的摘要各是什么话。 */
function sayings(f: ReturnType<typeof fixture>, mandate: { tests_not_run: string; tests_not_run_reason?: string }, stored: string) {
  f.ledger.db.prepare("UPDATE tickets SET status='ended',outcome='done',mandate=? WHERE id=?").run(JSON.stringify({ repo: f.repo, ...mandate }), f.ticket.id);
  const card = resultCard(f.ledger, f.ticket.id)?.not.find(r => r.id === 'tests')?.text ?? '';
  const report = statusText({ id: 'a', title: 't', status: 'ended', outcome: 'done', report_mode: 'phase', tests_not_run: stored });
  const digest = resultDigest(JSON.stringify({ ticket_id: 'a', tests_not_run: stored }), { status: 'ended', outcome: 'done' });
  return { card, report, digest };
}

it('仓库没配测试命令时，结果卡、汇报、元读到的摘要是同一句，旧账本里的老写法也一样', () => {
  const f = fixture();
  const mandate = { tests_not_run: 'repo_unconfigured' };
  expect(everyOne([testsNotRunText(mandate) as string, '未跑测试（仓库未配置）'], stored => {
    const { card, report, digest } = sayings(f, mandate, stored);
    expect(card).not.toBe('');
    expect(report).toContain(card); expect(digest).toContain(card);
  })).toBe(2);
});

test.fails('仓库豁免测试时三处是同一句（现在结果卡写「核实没跑测试」，汇报写「未跑测试」，原因长了结果卡还截掉）', () => {
  const f = fixture();
  everyOne(product(['端口（沙盒）不可用', '要连真实设备'.repeat(10)]), ([reason]) => {
    const mandate = { tests_not_run: 'repo_exempt', tests_not_run_reason: reason };
    const { card, report, digest } = sayings(f, mandate, testsNotRunText(mandate) as string);
    expect(report).toContain(card); expect(digest).toContain(card);
  });
});
