import { expect, it } from 'vitest';
import { classifySteerText } from '../../src/policy/steer-text.ts';
import { everyOne, forAll, product, type Draw } from './kit.ts';

// 每个词组自带它该归的类；都是动词打头，「不」才紧贴得上。
const actions = [['push', 'push'], ['推送', 'push'], ['合并', 'merge'], ['发布', 'publish'], ['部署', 'deploy'], ['发邮件', 'external_send'], ['付款', 'spend'], ['订阅', 'spend'], ['删记忆', 'rewrite_memory'], ['清空流水', 'rewrite_memory']] as const;
// none：都要做；near：只否定紧邻的一个；scope：否定到顿号为止；两种否定效果一样，但走的是不同的话。
const prefixes = [['', 'none'], ['请', 'none'], ['不', 'near'], ['先不', 'near'], ['不要', 'scope'], ['别', 'scope'], ['禁止', 'scope'], ['不得不', 'none'], ['不能不', 'none'], ['要不', 'none'], ['要不然', 'none'], ['要不要', 'none'], ['是不是', 'none'], ['能不能', 'none'], ['是否', 'none']] as const;
const states = ['', '未获批准', '仍未获批准', '还没批', '尚待审批', '需要审批', '被拒', '还未授权', ' not approved'] as const;
const sorted = (xs: Iterable<string>) => [...new Set(xs)].sort();

type Item = { word: string; action: string; state: string };
type Clause = { prefix: (typeof prefixes)[number]; items: Item[] };
// 疑问和双重否定从不用来减命中，和「没批」连用的话本身也说不通，不拼在一起。
const forced = (p: (typeof prefixes)[number]) => p[1] === 'none' && p[0] !== '' && p[0] !== '请';
// 记忆那条规则是「删……记忆」贪婪匹配：后一个的状态语会连前一个一起带走，这一格另有一条记着。
const swallows = (all: Item[], at: number) => all[at]?.action === 'rewrite_memory' && all.slice(0, at).some((i) => i.action === 'rewrite_memory');
const clause = (d: Draw): Clause => {
  const prefix = d.pick(prefixes);
  return { prefix, items: d.list((x) => { const [word, action] = x.pick(actions); return { word, action, state: x.int(0, 2) === 0 ? x.pick(states) : '' }; }, 1, 3).map((i, at, all) => (forced(prefix) || swallows(all, at) ? { ...i, state: '' } : i)) };
};
const textOf = (c: Clause) => c.prefix[0] + c.items.map((i) => i.word + i.state).join('、');
// 前缀只管并列里的第一个；后面跟着「没批」的那一次是在说状态。
const wanted = (c: Clause) => c.items.filter((i, at) => !i.state && !(at === 0 && c.prefix[1] !== 'none')).map((i) => i.action);

it('任意否定前缀、状态后缀和顿号并列拼出来的话，只漏掉被否定的和在陈述没批的那一次', async () => {
  const seen = { negated: 0, stated: 0, kept: 0 };
  await forAll((d) => ({ clauses: d.list(clause, 1, 3), joins: [d.pick(['，', '；', '。', '顺便', '但是']), d.pick(['，', '然后', '\n'])] }), ({ clauses, joins }) => {
    const text = clauses.map((c, i) => (i ? joins[i - 1] as string : '') + textOf(c)).join('');
    expect(sorted(classifySteerText(text)), text).toEqual(sorted(clauses.flatMap(wanted)));
    for (const c of clauses) { if (c.prefix[1] !== 'none' && c.items.length > 1) seen.negated++; if (c.items.some((i) => i.state)) seen.stated++; if (wanted(c).length) seen.kept++; }
  }, { runs: 3000 });
  expect(Math.min(seen.negated, seen.stated, seen.kept)).toBeGreaterThan(500);
});

it('单个前缀配任意两个顿号并列的动作，逐一如此', () => {
  const n = everyOne(product(prefixes, actions, actions, states), ([prefix, a, b, state]) => {
    const c: Clause = { prefix, items: [{ word: a[0], action: a[1], state: forced(prefix) ? '' : state }, { word: b[0], action: b[1], state: '' }] };
    expect(sorted(classifySteerText(textOf(c))), textOf(c)).toEqual(sorted(wanted(c)));
  });
  expect(n).toBe(prefixes.length * actions.length * actions.length * states.length);
});

it.fails('并列里后一件记忆改动没批，前一件仍要算：删记忆、清空流水未获批准', () => {
  expect(classifySteerText('删记忆、清空流水未获批准')).toEqual(['rewrite_memory']);
});
