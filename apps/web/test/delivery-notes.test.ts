import { expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { DeliveryCheck, ResultCardResponse, TaskView } from '@yuan/shared';

// 没有 DOM：放大要圈焦点、听键盘，这里不测它。
vi.mock('../src/use-zoom.ts', () => ({ useZoom: () => [false, () => undefined] }));
vi.mock('react', async original => {
  const { fakeHooks } = await import('./intro-hooks.ts');
  const actual = await original<typeof import('react')>();
  return { ...actual, ...fakeHooks(actual) };
});

const { mount, nodes, text, click } = await import('./intro-harness.ts');
const { DeliveryNotes, DeliveryChecks, TaskStrip } = await import('../src/task-thread.tsx');
const { fakeOps } = await import('./fake-ops.ts');

const html = (notes: Parameters<typeof DeliveryNotes>[0]['notes']) => renderToStaticMarkup(createElement(DeliveryNotes, { notes }));

it('没有提醒就什么都不画', () => { expect(html([])).toBe(''); });
it('工人说明未完成的和可能未完成的分两组，各自只放自己那几条', () => {
  const out = html([{ item: '导出按钮', why: '改动里只有命令', disclosed: false }, { item: '英文版', why: '工人说没时间', disclosed: true }]);
  const missing = /<section[^>]*data-notes="missing"[^>]*>(.*?)<\/section>/.exec(out)?.[1] ?? ''; const disclosed = /<section[^>]*data-notes="disclosed"[^>]*>(.*?)<\/section>/.exec(out)?.[1] ?? '';
  expect(missing).toContain('可能未完成'); expect(missing).toContain('导出按钮'); expect(missing).toContain('改动里只有命令'); expect(missing).not.toContain('英文版');
  expect(disclosed).toContain('工人说明未完成'); expect(disclosed).toContain('英文版'); expect(disclosed).not.toContain('导出按钮');
});
it('只有一类时只画那一组', () => {
  const out = html([{ item: '英文版', why: '工人说没时间', disclosed: true }]);
  expect(out).toContain('工人说明未完成'); expect(out).not.toContain('可能未完成');
});

const ok: DeliveryCheck = { kind: 'file', target: 'report.pdf', status: 'pass', text: '打得开，3 页' };
const ok2: DeliveryCheck = { kind: 'page', target: 'index.html', status: 'pass', text: '打开正常' };
const unsure: DeliveryCheck = { kind: 'page', target: 'app.html', status: 'skipped', text: '要起服务才能看' };
const bad: DeliveryCheck = { kind: 'links', target: '汇报', status: 'fail', text: '1 个链接打不开：https://gone.dev/x' };

function draw(checks: DeliveryCheck[]) {
  const m = mount(DeliveryChecks, { checks });
  const all = () => nodes(m.tree);
  const button = () => all().find(e => e.type === 'button');
  const group = (label: string) => text(all().find(e => e.type === 'section' && e.props['aria-label'] === label));
  return { m, all, button, group, state: () => all().find(e => e.props['data-checks'])?.props['data-checks'], out: () => text(m.tree) };
}

it('没查过就什么都不画', () => { expect(draw([]).m.tree).toBeNull(); });

it('全过只有一行，点开看明细，再点收起', () => {
  const r = draw([ok, ok2]);
  expect(r.state()).toBe('pass');
  expect(r.out()).toBe('检查通过 · 2 项');
  expect(r.button()?.props['aria-expanded']).toBe(false);
  click(r.button());
  expect(r.button()?.props['aria-expanded']).toBe(true);
  for (const c of [ok, ok2]) { expect(r.out()).toContain(c.target); expect(r.out()).toContain(c.text); }
  click(r.button());
  expect(r.out()).toBe('检查通过 · 2 项');
});

it('有无法判断的不说检查通过、不打勾，展开后分组列', () => {
  const r = draw([ok, unsure]);
  expect(r.state()).toBe('skipped');
  expect(r.out()).toContain('1 项通过，1 项无法判断');
  expect(r.out()).not.toContain('检查通过');
  expect(r.all().some(e => e.props['data-mark'] === 'ok')).toBe(false);
  expect(r.out()).not.toContain(unsure.target);
  click(r.button());
  expect(r.group('无法判断')).toContain(unsure.target); expect(r.group('无法判断')).toContain(unsure.text);
  expect(r.group('无法判断')).not.toContain(ok.target);
  expect(r.group('通过')).toContain(ok.target); expect(r.group('通过')).not.toContain(unsure.target);
});

it('没过的不用点就看得到，其余点开才列；网址只当字', () => {
  const r = draw([ok, bad, unsure]);
  expect(r.state()).toBe('fail');
  expect(r.group('检查未通过')).toContain(bad.target); expect(r.group('检查未通过')).toContain(bad.text);
  expect(r.out()).not.toContain(ok.target); expect(r.out()).not.toContain(unsure.target);
  expect(r.all().some(e => e.props['data-mark'] === 'ok')).toBe(false);
  click(r.button());
  expect(r.out()).toContain(ok.target); expect(r.out()).toContain(unsure.target);
  expect(r.group('检查未通过')).not.toContain(ok.target); expect(r.group('检查未通过')).not.toContain(unsure.target);
  expect(r.all().some(e => e.type === 'a')).toBe(false);
});

it('全没过时没有可展开的按钮', () => {
  const r = draw([bad]);
  expect(r.state()).toBe('fail');
  expect(r.group('检查未通过')).toContain(bad.target);
  expect(r.button()).toBeUndefined();
});

const task: TaskView = { id: 'plain', rev: 1, report_mode: 'phase', assignment_ids: ['a'], title: '写份报告', worker: 'codex', branch: null, baseline: null,
  status: 'completed', ticket_status: 'ended', outcome: 'done', accepted_at: null, branch_discarded_at: null, steers: [], delegations: [], events: [],
  wording: { recorded: '', delivered: null, confirmed: '工人已结束' } };
async function strip(id: string, card: ResultCardResponse) {
  const read = vi.fn(async (path: string) => new Response(JSON.stringify(path.endsWith('/result') ? card : {}), { status: path.endsWith('/result') ? 200 : 404 }));
  const m = mount(TaskStrip, { task: { ...task, id }, events: [], read, changed: vi.fn(), ops: fakeOps() });
  await m.settle();
  return m;
}
const card: ResultCardResponse = { id: 'plain', did: [], not: [], summary: '', judge: [{ item: '英文版', why: '没找到英文内容', disclosed: false }] };

it('任务详情里检查结果排在提醒前面，条目不串', async () => {
  const m = await strip('plain', { ...card, plain: { artifacts: [], docs: [], started_at: null, ended_at: null, elapsed_ms: null, worker: 'codex', worker_said: null, checks: [bad] } });
  const sections = nodes(m.tree).filter(e => e.type === 'section').map(text);
  const checks = sections.findIndex(s => s.startsWith('检查未通过')), notes = sections.findIndex(s => s.startsWith('可能未完成'));
  expect(checks).toBeGreaterThanOrEqual(0); expect(notes).toBeGreaterThan(checks);
  expect(sections[checks]).toContain(bad.target); expect(sections[checks]).not.toContain('英文版');
  expect(sections[notes]).toContain('英文版'); expect(sections[notes]).not.toContain(bad.target);
});

it('有仓库的任务不画检查结果', async () => {
  const m = await strip('repo', card);
  expect(text(m.tree)).toContain('可能未完成');
  expect(nodes(m.tree).some(e => e.props['data-checks'] !== undefined)).toBe(false);
});
