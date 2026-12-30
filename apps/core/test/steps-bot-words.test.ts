// bot 这条线的工具在看板上的步骤文字和汇总那一句：不露工具的内部名。
import { expect, it } from 'vitest';
import { stepSummary } from '@yuan/shared';
import { describeStep } from '../src/agent/steps.ts';

const lookups = { ticketTitle: () => undefined };
const step = (tool: string, a: object) => { const s = describeStep(tool, a, undefined, lookups); return `${s.verb} ${s.title}`.trim(); };
const TOOLS = ['create_bot', 'propose_bot', 'set_bot_model', 'set_bot_pulse', 'assign_bot', 'steer_bot', 'answer_bot', 'ask_yuan', 'open_side', 'set_bot_kit', 'hand_back', 'ask_peer'];

it('汇总那一句里没有工具名', () => {
  for (const tool of TOOLS) expect(stepSummary([{ tool, title: '', status: 'done' }])).not.toContain('_');
  expect(stepSummary([{ tool: 'set_bot_model', title: '', status: 'done' }])).toBe('更换了 1 次 bot 模型');
  expect(stepSummary([{ tool: 'open_side', title: '', status: 'done' }])).toBe('新建了 1 个旁聊');
  expect(stepSummary([{ tool: 'propose_skill', title: '', status: 'done' }])).toBe('编写了 1 个技能');
});

it('展开后每一步写的是做了什么', () => {
  expect(step('create_bot', { name: '研究员', role: '查资料' })).toBe('建 bot 研究员');
  expect(step('propose_bot', { name: '记账', role: '对账', skills: [], reason: '常做' })).toBe('提议 bot 记账');
  expect(step('assign_bot', { bot: '记账', title: '对十月的账' })).toBe('交活 记账 · 对十月的账');
  expect(step('steer_bot', { ticket: 't1', text: '只看招行卡' })).toBe('补充给 bot 只看招行卡');
  expect(step('answer_bot', { ticket: 't1', answer: '用上个月的表' })).toBe('回 bot 用上个月的表');
  expect(step('propose_skill', { name: '拆解选题', description: 'd', body: 'b' })).toBe('存技能 拆解选题');
  expect(step('ask_yuan', { question: '表在哪' })).toBe('问元 表在哪');
  expect(step('set_bot_kit', { bot: '邮件', mcp: ['gmail'] })).toBe('分工具 邮件');
  expect(step('hand_back', { summary: '三款都有免费版' })).toBe('填交接单 三款都有免费版');
  expect(step('ask_peer', { question: '价格哪来的' })).toBe('问上一步 价格哪来的');
  expect(step('open_side', { title: '装修预算', about: '厨房怎么改' })).toBe('开旁聊 装修预算');
  expect(step('set_bot_model', { bot: '研究员', brain: 'claude' })).toBe('换模型 研究员 · claude');
  expect(step('set_bot_model', { bot: '研究员', brain: null })).toBe('换模型 研究员 · 跟随元');
  expect(step('set_bot_model', { bot: '研究员' })).toBe('看模型 研究员');
  expect(step('setup_delivery_team', { product_bot: '产品', review_bot: '验收' })).toBe('建 bot 产品 · 验收');
  expect(step('plan', { title: '录屏推荐', steps: [] })).toBe('列清单 录屏推荐');
  expect(step('plan', { plan_id: 'p1', title: '录屏推荐', steps: [] })).toBe('改清单 录屏推荐');
  expect(step('judge_step', { plan_id: 'p1', key: 'draft', verdict: 'redo' })).toBe('检查步骤 返工');
});
