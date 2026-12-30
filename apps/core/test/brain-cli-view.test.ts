import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AGED_CHARS, AGED_MS, AGED_TOKENS, ROTATE_CHARS, ROTATE_TOKENS, SessionStore, rotate, stableHash, turnMessage, viewColumns } from '../src/agent/brain/cli.ts';
import type { SessionRow } from '../src/agent/brain/cli.ts';
import type { BrainMessage, BrainPrompt } from '../src/agent/brain/types.ts';
import { Ledger } from '../src/ledger/db.ts';

const user = (id: string, text: string, seq: number, turnId?: string): BrainMessage => ({ id, role: 'user', text, at: seq, seq, ...(turnId && { turnId }) });
const reply = (id: string, text: string, seq: number, turnId: string): BrainMessage => ({ id, role: 'assistant', text, at: seq, seq, turnId });
const worker = (id: string, text: string, seq: number): BrainMessage => ({ id, role: 'user', text: `<yuan_data type="task_event">${text}</yuan_data>`, at: seq, seq });
const prompt = (memory = '记忆原文'): BrainPrompt => ({ stable: '人设', memory, summary: '摘要原文', turn: '背景原文', system: '' });

type Turn = { history: BrainMessage[]; pending: BrainMessage[]; prompt?: BrainPrompt; historyNote?: string; tools?: NonNullable<Parameters<typeof turnMessage>[0]['tools']> };
/** 照大脑文件的存法走一轮：发出去、答完，记下这一轮的 turnId 和真实上下文。 */
function run(row: SessionRow | undefined, turnId: string, t: Turn, real?: number, compacted = false) {
  const message = turnMessage({ prompt: prompt(), ...t }, row);
  const next: SessionRow = { session_id: message.fresh ? `s-${turnId}` : row?.session_id ?? '', seen_id: message.seen, seen_turn: turnId,
    injected: (message.fresh ? 0 : row?.injected ?? 0) + message.text.length, pid: null, stable: message.stable, ...viewColumns(message, row, true, real, compacted) };
  return { message, row: next };
}
const background = '<元·本轮背景>\n背景原文\n</元·本轮背景>';

describe('订阅 CLI 每轮写进去的那条消息', () => {
  // 第一轮开新会话；第二轮来时历史里是第一轮的来话和回复。
  const first = () => run(undefined, 't1', { history: [], pending: [user('u1', '第一问', 1)] });
  const second = { history: [user('u1', '第一问', 1, 't1'), reply('a1', '第一答', 2, 't1')], pending: [user('u2', '第二问', 3)] };

  it('接着聊的第二轮只有背景块和来话，没有长期记忆和摘要', () => {
    const one = first();
    expect(one.message.text).toContain('记忆原文'); expect(one.message.text).toContain('摘要原文');
    const two = run(one.row, 't2', second);
    expect(two.message.fresh).toBe(false);
    expect(two.message.text).toBe(`${background}\n\n第二问`);
  });

  it('长期记忆变了：那一轮最前面带新记忆并说以这一块为准，再下一轮不带', () => {
    const two = run(first().row, 't2', second);
    const three = run(two.row, 't3', { ...second, prompt: prompt('新记忆'), history: [...second.history, user('u2', '第二问', 3, 't2'), reply('a2', '第二答', 4, 't2')],
      pending: [user('u3', '第三问', 5)] });
    expect(three.message.text).toBe(`<元·长期记忆>\n长期记忆有更新，以这一块为准。\n新记忆\n</元·长期记忆>\n\n${background}\n\n第三问`);
    const four = run(three.row, 't4', { prompt: prompt('新记忆'), history: [...second.history, user('u3', '第三问', 5, 't3'), reply('a3', '第三答', 6, 't3')],
      pending: [user('u4', '第四问', 7)] });
    expect(four.message.text).toBe(`${background}\n\n第四问`);
  });

  describe('背景里不常变的块', () => {
    const plan = '<yuan_data kind="plan">\n清单甲 $& 进行中\n</yuan_data>'; const plan2 = plan.replace('进行中', '做完了');
    const seed = '开旁聊时主线在说的：\n<yuan_data kind="seed">\n近况\n</yuan_data>';
    const at = (scene: string, parts: Record<string, string | null>): BrainPrompt => ({ ...prompt(), turn: [...Object.values(parts), scene].filter(Boolean).join('\n\n'),
      standing: Object.entries(parts).map(([name, text]) => ({ name, text })) });
    const inner = (text: string) => /<元·本轮背景>\n([\s\S]*)\n<\/元·本轮背景>/.exec(text)?.[1];
    const ask = (n: number) => ({ history: [], pending: [user(`u${n}`, `第${n}问`, n)] });

    it('新会话全发；没变的只点名，现场照发', () => {
      const one = run(undefined, 't1', { ...ask(1), prompt: at('现场一', { 清单: plan, 旁聊近况: seed }) });
      expect(inner(one.message.text)).toBe(`${plan}\n\n${seed}\n\n现场一`);
      const two = run(one.row, 't2', { ...ask(2), prompt: at('现场二', { 清单: plan, 旁聊近况: seed }) });
      expect(inner(two.message.text)).toBe('现场二\n\n没变、照上面最近那块的：清单、旁聊近况。');
    });

    it('变了的整块重发，再下一轮又不发', () => {
      const one = run(undefined, 't1', { ...ask(1), prompt: at('现场一', { 清单: plan, 旁聊近况: seed }) });
      const two = run(one.row, 't2', { ...ask(2), prompt: at('现场二', { 清单: plan2, 旁聊近况: seed }) });
      expect(inner(two.message.text)).toBe(`${plan2}\n\n现场二\n\n没变、照上面最近那块的：旁聊近况。`);
      expect(inner(run(two.row, 't3', { ...ask(3), prompt: at('现场三', { 清单: plan2, 旁聊近况: seed }) }).message.text)).not.toContain('清单甲');
    });

    it('没有了只说一次，又有了照发；这一轮不给看的不算没有了', () => {
      const one = run(undefined, 't1', { ...ask(1), prompt: at('现场一', { 清单: plan, 近期的事: '近期甲' }) });
      const two = run(one.row, 't2', { ...ask(2), prompt: at('现场二', { 清单: null }) });
      expect(inner(two.message.text)).toBe('现场二\n\n这会儿没有了：清单。');
      const three = run(two.row, 't3', { ...ask(3), prompt: at('现场三', { 清单: null, 近期的事: '近期甲' }) });
      expect(inner(three.message.text)).toBe('现场三\n\n没变、照上面最近那块的：近期的事。');
      expect(inner(run(three.row, 't4', { ...ask(4), prompt: at('现场四', { 清单: plan }) }).message.text)).toBe(`${plan}\n\n现场四`);
    });

    it('换了新会话、CLI 自己压缩过、这轮没发出去，都不能当它见过', () => {
      const full = { ...ask(2), prompt: at('现场二', { 清单: plan }) };
      const one = run(undefined, 't1', { ...ask(1), prompt: at('现场一', { 清单: plan }) }, ROTATE_TOKENS + 1);
      expect(inner(run(one.row, 't2', full).message.text)).toContain('清单甲');
      const packed = run(undefined, 't1', { ...ask(1), prompt: at('现场一', { 清单: plan }) }, 1_000, true);
      expect(inner(run(packed.row, 't2', full).message.text)).toContain('清单甲');
      const seen = run(undefined, 't1', { ...ask(1), prompt: at('现场一', { 清单: plan }) }).row;
      const lost = turnMessage({ ...ask(2), prompt: at('现场二', { 清单: plan2 }) }, seen);
      expect(viewColumns(lost, seen, false).turn_blocks).toBe(seen.turn_blocks);
    });
  });

  describe('接回的会话看不到同名工具的更新', () => {
    const tool = (name: string, parameters: object = {}, description = '说明') => ({ name, label: name, description, parameters, execute: async () => ({ content: [], details: {} }) });
    const a = tool('a', { type: 'object' }); const b = tool('b');
    const ask = { history: [], pending: [user('u2', '第二问', 3)] };
    const after = (tools: ReturnType<typeof tool>[]) => turnMessage({ prompt: prompt(), ...ask, tools }, run(undefined, 't1', { ...ask, tools: [a, b] }).row).fresh;

    it('同名工具参数变了：开新会话', () => {
      expect(after([tool('a', { type: 'object', properties: { x: {} } }), b])).toBe(true);
    });

    it('只是说明变了、新加一个、去掉一个：接着聊', () => {
      expect(after([tool('a', { type: 'object' }, '新说明'), b])).toBe(false);
      expect(after([a, b, tool('c')])).toBe(false);
      expect(after([a])).toBe(false);
    });

    it('改版前的账没记过参数：开新会话', () => {
      const old = run(undefined, 't1', ask).row;
      expect(turnMessage({ prompt: prompt(), ...ask, tools: [a] }, old).fresh).toBe(true);
    });
  });

  it('上一轮真实上下文 10.1 万：开新会话，依次是记忆、摘要、原文、背景、来话', () => {
    const two = run(first().row, 't2', second, ROTATE_TOKENS + 1_000);
    const three = run(two.row, 't3', { history: [...second.history, user('u2', '第二问', 3, 't2'), reply('a2', '第二答', 4, 't2')],
      pending: [user('u3', '第三问', 5)], historyNote: '（更早的原文没带上）' });
    expect(three.message.fresh).toBe(true);
    const text = three.message.text;
    const order = ['<元·长期记忆>', '记忆原文', '<更早对话的摘要>', '摘要原文', '<之前的对话>', '（更早的原文没带上）', '主人：第一问', '元：第一答', '元：第二答', background, '第三问']
      .map((s) => text.indexOf(s));
    expect(order.every((i, n) => i >= 0 && (n === 0 || i > (order[n - 1] ?? 0)))).toBe(true);
    // 刚换的会话没报过用量，不能把上一段会话的 10 万带过来。
    expect(three.row.input_tokens).toBeNull();
    expect(run(first().row, 't2', second, ROTATE_TOKENS).row.input_tokens).toBe(ROTATE_TOKENS);
    expect(turnMessage({ prompt: prompt(), ...second }, { ...first().row, input_tokens: ROTATE_TOKENS }).fresh).toBe(false);
  });

  it('工人在两轮之间回了结果：下一轮的之前的对话里只有这一条，再下一轮不带', () => {
    const two = run(first().row, 't2', second);
    const history = [...second.history, user('u2', '第二问', 3, 't2'), reply('a2', '第二答', 4, 't2'), worker('w1', '工人结果', 5)];
    const three = run(two.row, 't3', { history, pending: [user('u3', '第三问', 6)] });
    expect(three.message.text).toBe(`<之前的对话>\n<yuan_data type="task_event">工人结果</yuan_data>\n</之前的对话>\n\n${background}\n\n第三问`);
    const four = run(three.row, 't4', { history: [...history, user('u3', '第三问', 6, 't3'), reply('a3', '第三答', 7, 't3')], pending: [user('u4', '第四问', 8)] });
    expect(four.message.text).toBe(`${background}\n\n第四问`);
  });

  it('工人在回合进行中回了结果、没插进这一轮：下一轮带上；插进去的话不再重复', () => {
    const two = run(first().row, 't2', second);
    // 第三轮发出去时最大序号是 5；工人结果 6 是回合里落盘的，插话 7 被这一轮收下，回复 8 答了它。
    const sent = { history: [...second.history, user('u2', '第二问', 3, 't2'), reply('a2', '第二答', 4, 't2')], pending: [user('u3', '第三问', 5)] };
    const three = run(two.row, 't3', sent);
    expect(three.row.seen_seq).toBe(5);
    const history = [...sent.history, user('u3', '第三问', 5, 't3'), worker('w2', '回合里的工人结果', 6), user('s1', '插一句', 7, 't3'), reply('a3', '第三答', 8, 't3')];
    const four = run(three.row, 't4', { history, pending: [user('u4', '第四问', 9)] });
    expect(four.message.text).toBe(`<之前的对话>\n<yuan_data type="task_event">回合里的工人结果</yuan_data>\n</之前的对话>\n\n${background}\n\n第四问`);
  });

  it('从不报用量的 agent：累计字数过了 30 万字才换', () => {
    const row = first().row;
    expect(row.input_tokens).toBeNull();
    expect(turnMessage({ prompt: prompt(), ...second }, { ...row, injected: ROTATE_CHARS }).fresh).toBe(false);
    expect(turnMessage({ prompt: prompt(), ...second }, { ...row, injected: ROTATE_CHARS + 1 }).fresh).toBe(true);
  });

  describe('放久了又不小的会话', () => {
    const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
    const rows: [string, Partial<SessionRow>, boolean][] = [
      ['隔了 2 小时多、超过 6 万', { updated_at: ago(AGED_MS + 60_000), input_tokens: AGED_TOKENS + 1 }, true],
      ['隔了 2 小时多、刚好 6 万', { updated_at: ago(AGED_MS + 60_000), input_tokens: AGED_TOKENS }, false],
      ['差一分钟到 2 小时、超过 6 万', { updated_at: ago(AGED_MS - 60_000), input_tokens: AGED_TOKENS + 1 }, false],
      ['不报用量、隔了 2 小时多、超过 18 万字', { updated_at: ago(AGED_MS + 60_000), input_tokens: null, injected: AGED_CHARS + 1 }, true],
      ['不报用量、隔了 2 小时多、刚好 18 万字', { updated_at: ago(AGED_MS + 60_000), input_tokens: null, injected: AGED_CHARS }, false],
    ];
    it.each(rows)('%s', (_name, patch, fresh) => {
      const row = { ...first().row, ...patch };
      expect(turnMessage({ prompt: prompt(), ...second }, row).fresh).toBe(fresh);
      // 预热用 rotate 判，两边要一致。
      expect(rotate(row, row.stable as string)).toBe(fresh);
    });

    it('存下再读出来带着上一轮的时间，放了 3 小时就认得出', () => {
      const ledger = new Ledger(mkdtempSync(join(tmpdir(), 'yuan-aged-')));
      try {
        const store = new SessionStore(ledger.db, 'claude');
        const row = { ...first().row, input_tokens: AGED_TOKENS + 1 };
        store.save('web', row);
        expect(rotate(store.get('web'), row.stable as string)).toBe(false);
        ledger.db.prepare('UPDATE brain_sessions SET updated_at=?').run(ago(3 * 3_600_000));
        expect(rotate(store.get('web'), row.stable as string)).toBe(true);
      } finally { ledger.close(); }
    });
  });

  it('换新会话时那句回复后面带「这一轮做过」，接着聊不带', () => {
    const did = '<yuan_data kind="turn_steps">\n（这一轮做过：跑 测试）\n</yuan_data>';
    const history = [user('u1', '第一问', 1, 't1'), { ...reply('a1', '第一答', 2, 't1'), did }];
    expect(turnMessage({ prompt: prompt(), history, pending: [user('u2', '第二问', 3)] }, undefined).text).toContain(`元：第一答\n${did}`);
    // 接着聊时补进来的、会话没见过的回复也不带。
    const unseen = { ...reply('a9', '别处发的汇报', 9, 't9'), did };
    const resumed = turnMessage({ prompt: prompt(), history: [...history, unseen], pending: [user('u2', '第二问', 10)] }, first().row);
    expect(resumed.fresh).toBe(false);
    expect(resumed.text).toContain('别处发的汇报');
    expect(resumed.text).not.toContain('这一轮做过');
  });

  it('加列之前留下的旧会话没有序号：从头喂一遍', () => {
    const old: SessionRow = { session_id: 'old', seen_id: 'u1', seen_turn: 't1', injected: 10, pid: null, stable: stableHash('人设'), memory_hash: null, input_tokens: null, seen_seq: null };
    const message = turnMessage({ prompt: prompt(), ...second }, old);
    expect(message.fresh).toBe(true); expect(message.text).toContain('主人：第一问');
  });

  describe('超线后看新会话起步多大', () => {
    // 全部历史估下来 8 万多，超过 7 万；两轮之后上一轮真实上下文 10.1 万。
    const big = '问'.repeat(80_000);
    const bigHistory = [user('u1', '第一问', 1, 't1'), reply('a1', '第一答', 2, 't1'), user('u2', big, 3, 't2'), reply('a2', '第二答', 4, 't2')];
    const over = () => run(first().row, 't2', { history: second.history, pending: [user('u2', big, 3)] }, ROTATE_TOKENS + 1_000);
    const third = { history: [...bigHistory, worker('w1', '工人结果', 5)], pending: [user('u3', '第三问', 6)] };

    it('历史很大：留在原会话，只补没见过的加背景和来话，不重发记忆和摘要', () => {
      const three = run(over().row, 't3', third);
      expect(three.message.fresh).toBe(false);
      expect(three.message.text).toBe(`<之前的对话>\n<yuan_data type="task_event">工人结果</yuan_data>\n</之前的对话>\n\n${background}\n\n第三问`);
      expect(three.message.text).not.toContain('记忆原文'); expect(three.message.text).not.toContain('摘要原文');
    });

    it('同样的大历史，不变段指纹变了：仍然开新会话', () => {
      const three = run(over().row, 't3', { ...third, prompt: { ...prompt(), stable: '新人设' } });
      expect(three.message.fresh).toBe(true);
      expect(three.message.text).toContain('记忆原文'); expect(three.message.text).toContain('摘要原文');
    });

    it('从不报用量的 agent：累计字数过线、历史超 7 万不换；历史很小才换', () => {
      const row = { ...over().row, input_tokens: null, injected: ROTATE_CHARS + 1 };
      expect(turnMessage({ prompt: prompt(), ...third }, row).fresh).toBe(false);
      const small = { history: second.history, pending: [user('u2', '第二问', 3)] };
      expect(turnMessage({ prompt: prompt(), ...small }, { ...first().row, injected: ROTATE_CHARS + 1 }).fresh).toBe(true);
    });
  });

  describe('CLI 自己压缩过会话', () => {
    it('压缩那一轮：序号记空，记忆指纹和真实上下文照常；下一轮从头喂，不管起步多大', () => {
      const one = first();
      const two = run(one.row, 't2', second, 30_000, true);
      expect(two.message.fresh).toBe(false);
      expect(two.row.seen_seq).toBeNull(); expect(two.row.memory_hash).toBe(two.message.memoryHash); expect(two.row.input_tokens).toBe(30_000);
      const big = '问'.repeat(80_000);
      const history = [...second.history, user('u2', big, 3, 't2'), reply('a2', '第二答', 4, 't2')];
      const three = turnMessage({ prompt: prompt(), history, pending: [user('u3', '第三问', 5)] }, two.row);
      expect(three.fresh).toBe(true);
      for (const s of ['记忆原文', '摘要原文', '主人：第一问', '元：第一答', '元：第二答', '第三问']) expect(three.text).toContain(s);
    });

    it('没发出去的那一轮：压缩不起作用', () => {
      const one = first();
      const message = turnMessage({ prompt: prompt(), ...second }, one.row);
      expect(viewColumns(message, one.row, false, undefined, true).seen_seq).toBe(one.row.seen_seq);
    });
  });
});
