// yuan chat 的纯函数：一行输入是什么动作，收件箱条目出什么卡、什么键、打哪个接口。
import { describe, expect, it } from 'vitest';
import type { InboxItem, PlanStepView, PlanView, TaskView } from '@yuan/shared';
import { awaitingAcceptance, cardLines, doneLine, inboxCard, paint, parseLine, planLines, taskLines, verdictCard, type Card } from '../src/chat/view.ts';

const plain = paint(false);
const item = (extra: Partial<InboxItem>): InboxItem => ({ id: 'ib-1', kind: 'alert', ref_id: null, body: null, status: 'open', created_at: 'x', context: { task_title: '清理旧接口', worker: 'codex', worktree: null, branch: null, ticket_id: 'tk-1' }, ...extra });
const keysOf = (card: Card | null) => (card?.keys ?? []).map(k => k.key);
const callOf = (card: Card | null, key: string, arg = '') => card?.keys.find(k => k.key === key)?.call(arg) ?? null;

const approval = (extra: Partial<InboxItem> = {}) => item({
  kind: 'approval', ref_id: 'ap-1',
  approval: { id: 'ap-1', ticket_id: 'tk-1', action: 'push', status: 'pending', decided_at: null, detail: { action: 'push', attempted: true, request: { toolCall: { rawInput: { command: 'git push origin feat/x' } } } } },
  ...extra,
});

describe('inboxCard', () => {
  it('审批卡：可批准时有「批准」，不可批准只剩拒绝；批准拒绝都带令牌', () => {
    const can = inboxCard(approval({ approvable: true }));
    expect(keysOf(can)).toEqual(['a', 'r']);
    expect(can?.keys.map(k => k.label)).toEqual(['批准', '拒绝']);
    expect(callOf(can, 'a')).toMatchObject({ method: 'POST', path: '/api/privileged/approvals/ap-1/approve', nonce: { card_kind: 'approval_approve', card_id: 'ap-1' } });
    expect(callOf(can, 'r')).toMatchObject({ path: '/api/privileged/approvals/ap-1/reject', nonce: { card_kind: 'approval_reject', card_id: 'ap-1' } });
    expect(can?.detail).toContain('git push origin feat/x');

    const cannot = inboxCard(approval({ approvable: false }));
    expect(keysOf(cannot)).toEqual(['r']);
    expect(cannot?.keys.map(k => k.label)).not.toContain('批准');
  });

  it('问题卡：候选回答用 core 给的 guess/options 加「你定」，点候选和直接回答都打 answer', () => {
    const card = inboxCard(item({ kind: 'question', body: { question: '删不删？', guess: '删掉', options: ['保留', '删掉'] } }));
    expect(card?.title).toContain('codex 问：删不删？');
    expect(card?.keys.filter(k => /^\d$/.test(k.key)).map(k => k.label)).toEqual(['删掉', '保留', '你定']);
    expect(callOf(card, '2')).toEqual({ method: 'POST', path: '/api/inbox/ib-1/answer', body: { text: '保留' } });
    expect(callOf(card, 'd')).toMatchObject({ path: '/api/inbox/ib-1/resolve' });
    expect(card?.answer?.('随你')).toEqual({ method: 'POST', path: '/api/inbox/ib-1/answer', body: { text: '随你' } });
    expect(cardLines(1, card as Card, plain).join('\n')).toContain('<话> 回答');
  });

  it('问题卡没有选项时只有「你定」', () => {
    const card = inboxCard(item({ kind: 'question', body: { question: '叫什么？' } }));
    expect(card?.keys.filter(k => /^\d$/.test(k.key)).map(k => k.label)).toEqual(['你定']);
  });

  it('额度卡：一个候选工人直接换；多个要写名字，名字不在候选里不出动作', () => {
    const one = inboxCard(item({ kind: 'alert', body: { message: '额度用完' }, quota: { workers: ['claude-code'] } }));
    expect(keysOf(one)).toEqual(['w', 's']);
    expect(callOf(one, 'w')).toEqual({ method: 'POST', path: '/api/inbox/ib-1/quota', body: { choice: 'wait' } });
    expect(callOf(one, 's')).toEqual({ method: 'POST', path: '/api/inbox/ib-1/quota', body: { choice: 'switch', worker: 'claude-code' } });

    expect(inboxCard(item({ kind: 'alert', quota: { workers: ['api-1'] } }), () => '通义')?.keys.map(k => k.label)).toContain('换给 通义');
    const many = inboxCard(item({ kind: 'alert', quota: { workers: ['claude-code', 'codex'] } }));
    expect(many?.keys.find(k => k.key === 's')?.label).toBe('换工人 <claude-code|codex>');
    expect(callOf(many, 's', 'codex')).toMatchObject({ body: { choice: 'switch', worker: 'codex' } });
    expect(callOf(many, 's', 'gemini')).toBeNull();
    expect(callOf(many, 's', '')).toBeNull();
  });

  it('恢复卡：只有 y 收下和 x 放弃，都带令牌', () => {
    const card = inboxCard(item({ recovery: { ticket_id: 'tk-1', actions: [{ id: 'accept', label: '收下' }, { id: 'abandon', label: '放弃' }] } }));
    expect(keysOf(card)).toEqual(['y', 'x']);
    expect(card?.keys.map(k => k.label)).toEqual(['收下', '放弃']);
    expect(callOf(card, 'y')).toMatchObject({ method: 'POST', path: '/api/privileged/tasks/tk-1/accepted', nonce: { card_kind: 'accepted', card_id: 'tk-1' } });
    expect(callOf(card, 'x')).toMatchObject({ path: '/api/privileged/inbox/ib-1/abandon', nonce: { card_kind: 'inbox_abandon', card_id: 'ib-1' } });
  });

  it('只给 core 开出来的键：actions 里没有的不出', () => {
    const card = inboxCard(item({ recovery: { ticket_id: 'tk-1', actions: [{ id: 'abandon', label: '不做了' }] } }));
    expect(keysOf(card)).toEqual(['x']);
    expect(card?.keys[0]?.label).toBe('不做了');
  });

  it('等回话的事：先放着 / 不做了，打 waits 接口，不带令牌', () => {
    const card = inboxCard(item({ kind: 'wait', wait: { id: 'w-1', title: '订机票', missing: '哪天走？', asked_at: 'x', due: null, event_id: 'e-1', ask_event_id: null } }));
    expect(card).toMatchObject({ title: '订机票', detail: ['哪天走？'] });
    expect(card?.keys.map(k => `${k.key} ${k.label}`)).toEqual(['l 先放着', 'x 不做了']);
    expect(callOf(card, 'l')).toEqual({ method: 'POST', path: '/api/waits/w-1/later', body: {} });
    expect(callOf(card, 'x')).toEqual({ method: 'POST', path: '/api/waits/w-1/drop', body: {} });
    expect(card?.keys.every(k => callOf(card, k.key)?.nonce === undefined)).toBe(true);
  });

  it('channel: 开头的条目不出卡', () => {
    expect(inboxCard(item({ ref_id: 'channel:telegram' }))).toBeNull();
  });

  it('普通告警只有「已处理」', () => {
    const card = inboxCard(item({ body: '卡住了' }));
    expect(card?.keys.map(k => `${k.key} ${k.label}`)).toEqual(['d 已处理']);
    expect(card?.blocks).toBe(true);
  });
});

describe('verdictCard', () => {
  const card = verdictCard({ id: 'tk-9', title: '清理旧接口' });
  it('y 验收带令牌，q 质疑把话挂回这张票的线索，空话不动作', () => {
    expect(card.blocks).toBe(false);
    expect(callOf(card, 'y')).toMatchObject({ path: '/api/privileged/tasks/tk-9/accepted', nonce: { card_kind: 'accepted', card_id: 'tk-9' } });
    expect(callOf(card, 'q', ' 测试没跑 ')).toEqual({ method: 'POST', path: '/api/messages', body: { text: '测试没跑', thread_id: 'thr-tk-9' } });
    expect(callOf(card, 'q', '  ')).toBeNull();
  });
});

describe('parseLine', () => {
  const approve = inboxCard(approval({ approvable: true })) as Card;
  const question = inboxCard(item({ kind: 'question', body: { question: '删不删？' } })) as Card;
  const open = new Map<number, Card>([[1, approve], [2, question]]);

  it('卡号 + 键 = 对那张卡的动作', () => {
    expect(parseLine('1 a', open, 3)).toMatchObject({ kind: 'act', n: 1, label: '批准', call: { path: '/api/privileged/approvals/ap-1/approve' } });
    expect(parseLine('1 r', open, 3)).toMatchObject({ kind: 'act', n: 1, label: '拒绝', call: { path: '/api/privileged/approvals/ap-1/reject' } });
  });
  it('卡号 + 一句话 = 回答问题卡', () => {
    expect(parseLine('2 这是回答', open, 3)).toMatchObject({ kind: 'act', n: 2, label: '回答', call: { path: '/api/inbox/ib-1/answer', body: { text: '这是回答' } } });
  });
  it('不是问题的卡上敲了不认识的话，只重印键', () => {
    expect(parseLine('1 随便', open, 3)).toEqual({ kind: 'keys', n: 1 });
  });
  it('只敲卡号 = 把键再印一遍', () => {
    expect(parseLine('2', open, 3)).toEqual({ kind: 'keys', n: 2 });
    expect(parseLine(' 1  ', open, 3)).toEqual({ kind: 'keys', n: 1 });
  });
  it('卡已经关了 = 关了', () => {
    expect(parseLine('3', open, 3)).toEqual({ kind: 'closed', n: 3 });
    expect(parseLine('3 a', open, 3)).toEqual({ kind: 'closed', n: 3 });
  });
  it('号码没出现过的整行是对元说的话', () => {
    expect(parseLine('3 个苹果', new Map(), 0)).toEqual({ kind: 'say', text: '3 个苹果' });
    expect(parseLine('5 a', open, 3)).toEqual({ kind: 'say', text: '5 a' });
    expect(parseLine('0 a', open, 3)).toEqual({ kind: 'say', text: '0 a' });
    expect(parseLine('你好', open, 3)).toEqual({ kind: 'say', text: '你好' });
  });
  it('/quit 和空行', () => {
    expect(parseLine('/quit', open, 3)).toEqual({ kind: 'quit' });
    expect(parseLine('', open, 3)).toEqual({ kind: 'none' });
    expect(parseLine('   ', open, 3)).toEqual({ kind: 'none' });
  });
  it('验收卡上 y / q <话>', () => {
    const v = new Map<number, Card>([[1, verdictCard({ id: 'tk-9', title: 't' })]]);
    expect(parseLine('1 y', v, 1)).toMatchObject({ kind: 'act', label: '验收', call: { path: '/api/privileged/tasks/tk-9/accepted' } });
    expect(parseLine('1 q 漏了测试', v, 1)).toMatchObject({ kind: 'act', label: '质疑', call: { path: '/api/messages', body: { text: '漏了测试' } } });
    expect(parseLine('1 q', v, 1)).toEqual({ kind: 'keys', n: 1 });
  });
});

describe('印出来的字', () => {
  it('cardLines：编号、标题、详情缩进、键', () => {
    const card = inboxCard(approval({ approvable: true })) as Card;
    expect(cardLines(1, card, plain)).toEqual([
      '[1] 清理旧接口 · codex 请求推送到 feat/x 分支',
      '    git push origin feat/x',
      '    a 批准 · r 拒绝',
    ]);
  });
  it('cardLines：问题卡末尾有「<话> 回答」；带色时编号上色', () => {
    const card = inboxCard(item({ kind: 'question', body: { question: '删不删？' } })) as Card;
    expect(cardLines(2, card, plain).at(-1)).toBe('    1 你定 · d 已处理 · <话> 回答');
    expect(cardLines(2, card, paint(true))[0]).toContain('\x1b[36m[2]\x1b[0m');
  });
  it('doneLine', () => {
    expect(doneLine(12_340, 2, [{ title: '清理旧接口', wording: '做完了' }])).toBe('收工 · 12.3 秒 · 出过 2 张卡 · 清理旧接口 做完了');
    expect(doneLine(500, 0, [])).toBe('收工 · 0.5 秒 · 出过 0 张卡');
  });
  it('taskLines：首次见到说派给谁，进入开工/结局各一行，没变化不印', () => {
    const t = (over: Partial<TaskView>) => ({ id: 'tk-1', title: '清理旧接口', worker: 'codex', ticket_status: 'running', status: 'running', wording: { recorded: '在做', delivered: null, confirmed: null }, ...over }) as TaskView;
    expect(taskLines(undefined, t({ ticket_status: 'open', status: 'queued' as TaskView['status'] }))).toEqual(['派给 codex：清理旧接口']);
    expect(taskLines(undefined, t({ ticket_status: 'open', status: 'queued' as TaskView['status'], worker: 'api-1' }), () => '通义')).toEqual(['派给 通义：清理旧接口']);
    expect(taskLines('queued', t({}))).toEqual(['清理旧接口 · 开工']);
    // 开头那一页里没有的旧票被收下：不是新派的活。
    expect(taskLines(undefined, t({ ticket_status: 'ended', accepted_at: 'x' }))).toEqual([]);
    expect(taskLines('running', t({}))).toEqual([]);
    expect(taskLines('running', t({ ticket_status: 'ended', wording: { recorded: '在做', delivered: '做完了', confirmed: null } }))).toEqual(['清理旧接口 · 做完了']);
  });
  it('awaitingAcceptance：被后一单用到的票不单独待验收，后一单没做成（used_by 没了）又回来', () => {
    const t = (over: Partial<TaskView>) => ({ id: 'tk-1', ticket_status: 'ended', outcome: 'done', accepted_at: null, branch_discarded_at: null, ...over }) as TaskView;
    expect(awaitingAcceptance(t({}))).toBe(true);
    expect(awaitingAcceptance(t({ used_by: 'tk-2' }))).toBe(false);
    expect(awaitingAcceptance(t({ accepted_at: 'x' }))).toBe(false);
  });
});

describe('planLines', () => {
  const step = (over: Partial<PlanStepView>): PlanStepView => ({ key: 'a', title: '调研甲', expect: 'x', worker: null, model: null, effort: null, after: [], status: 'pending', ticket_id: null, redo_of: null, note: null, ...over });
  const plan = (steps: PlanStepView[], over: Partial<PlanView> = {}): PlanView => ({ turn_id: 't', id: 'plan-1', title: 'ADHD 体验站', status: 'active', stop_reason: null, rev: 1, steps, revisions: [], ...over });

  it('头一行是标题和过了几步，每步一行带状态记号、谁做；等着的写等谁', () => {
    const lines = planLines(plan([
      step({ key: 'a', title: '调研甲', status: 'passed', worker: 'claude-code' }),
      step({ key: 'b', title: '调研乙', status: 'running', worker: 'codex', model: 'gpt-x', effort: 'high' }),
      step({ key: 'c', title: '综合', status: 'pending', after: ['a', 'b'] }),
    ]));
    expect(lines[0]).toBe('· 清单「ADHD 体验站」 1/3');
    expect(lines[1]).toBe('    ✓ 调研甲（claude-code）');
    expect(lines[2]).toBe('    … 调研乙（codex · gpt-x · high）');
    // 甲已过，只等乙。
    expect(lines[3]).toBe('    · 综合 — 等 调研乙');
  });

  it('停下的步骤带停的原因；撤掉的步骤不印也不计数', () => {
    const lines = planLines(plan([
      step({ key: 'a', title: '调研甲', status: 'stopped', note: '两次都没交出文件' }),
      step({ key: 'b', title: '多余的', status: 'dropped' }),
    ], { status: 'stopped', stop_reason: 'stopped' }));
    expect(lines).toEqual(['· 清单「ADHD 体验站」 0/1 · 停了', '    ✗ 调研甲 — 两次都没交出文件']);
  });

  it('做完了和取消了各有收尾字样，进行中没有', () => {
    const done = [step({ status: 'passed' })];
    expect(planLines(plan(done))[0]).not.toMatch(/做完了|停了|取消了/);
    expect(planLines(plan(done, { status: 'done' }))[0]).toBe('· 清单「ADHD 体验站」 1/1 · 做完了');
    expect(planLines(plan(done, { status: 'stopped', stop_reason: 'cancelled' }))[0]).toBe('· 清单「ADHD 体验站」 1/1 · 取消了');
  });
});
