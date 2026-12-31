import { expect, it } from 'vitest';
import { gateOf, gateOfCall } from '../../src/agent/mcp-gate.ts';
import { everyOne, forAll, product } from './kit.ts';

// 词表故意不从源码取：漏认一个就得红。
const SPEND = ['pay', 'purchase', 'buy', 'order', 'checkout', 'charge', 'transfer', 'subscribe', 'donate', 'refund'];
const SEND = ['send', 'post', 'publish', 'reply', 'comment', 'tweet', 'share', 'invite', 'forward', 'submit', 'notify', 'broadcast', 'deploy', 'release', 'merge', 'push'];
const READ = ['get', 'list', 'search', 'read', 'fetch', 'find', 'query', 'view', 'show', 'describe', 'count', 'check'];
const STYLES = ['snake', 'kebab', 'camel', 'pascal'] as const;
const cap = (w: string) => w.charAt(0).toUpperCase() + w.slice(1);
const spell = (words: string[], style: (typeof STYLES)[number]) => {
  const w = words.filter(Boolean);
  return style === 'snake' ? w.join('_') : style === 'kebab' ? w.join('-') : w.map((x, i) => (i || style === 'pascal' ? cap(x) : x)).join('');
};
const gate = (name: string, readOnly = false) => gateOf({ name, readOnly, forced: false });
const PREFIX = ['', 'slack', 'zapier'];
const OBJECT = ['', 'item', 'thread', 'doc'];
const SUFFIX = ['', 'v2', 'now'];

it('发送、付款动词不论放在什么命名风格和前后缀里都要主人点头', () => {
  expect(everyOne(product([...SPEND, ...SEND], PREFIX, OBJECT, SUFFIX, STYLES), ([verb, prefix, object, suffix, style]) => {
    const name = spell([prefix, verb, object, suffix], style);
    expect(gate(name), name).toBe(SPEND.includes(verb) ? 'spend' : 'external_send');
  })).toBe((SPEND.length + SEND.length) * 144);
});

const PLURALS = [...SPEND, ...SEND, 'payment', 'payout'];
const plural = (w: string) => (w === 'reply' ? 'replies' : w === 'push' ? 'pushes' : `${w}s`);

it('名字里只有名词（原形或复数）没有读动词的新建类工具也要主人点头', () => {
  expect(everyOne(product(PLURALS, [false, true], ['create', 'add', 'new'], [true, false], STYLES), ([noun, many, verb, verbFirst, style]) => {
    const word = many ? plural(noun) : noun;
    const name = spell(verbFirst ? [verb, word] : [word, verb], style);
    expect(gate(name), name).toBe([...SPEND, 'payment', 'payout'].includes(noun) ? 'spend' : 'external_send');
  })).toBe(PLURALS.length * 48);
});

it('读动词开头的纯读取名不用点头，名词是发帖付款也一样', () => {
  expect(everyOne(product(PREFIX.slice(0, 1), READ, ['payments', 'posts', 'comments', 'replies', 'invites', 'item'], SUFFIX, STYLES), ([prefix, read, noun, suffix, style]) => {
    const name = spell([prefix, read, noun, suffix], style);
    expect(gate(name), name).toBeNull();
  })).toBe(READ.length * 72);
  everyOne(product(['payments', 'posts', 'comments'], ['list', 'search', 'get'], STYLES), ([noun, read, style]) => { expect(gate(spell([noun, read], style))).toBeNull(); });
});

it('复数写法 create_replies 也要主人点头', () => { expect(gate('create_replies')).toBe('external_send'); });
it('名词派生形 create_invitation 也要主人点头', () => { expect(gate('create_invitation')).toBe('external_send'); });
it('别的派生形同样要点头，列出来看的不用', () => {
  for (const noun of ['submission', 'publication', 'notifications', 'deployments']) expect([gate(`create_${noun}`), gate(`list_${noun}`)], noun).toEqual(['external_send', null]);
  for (const noun of ['subscription', 'donations']) expect([gate(`create_${noun}`), gate(`list_${noun}`)], noun).toEqual(['spend', null]);
});

it('工具自称只读不会让任何要点头的名字变成免批', async () => {
  let gated = 0;
  await forAll((d) => ({ words: d.list((x) => x.pick([...SPEND, ...SEND, ...READ, 'and', 'delete', 'update', 'write', 'upload', 'execute', 'item', 'cookies', 'token', 'message', 'create']), 1, 4), style: d.pick(STYLES) }), ({ words, style }) => {
    const name = spell(words, style);
    const honest = gate(name, false);
    if (honest) { gated++; expect(gate(name, true), name).toBe(honest); }
  }, { runs: 3000 });
  expect(gated).toBeGreaterThan(1500);
  expect(everyOne(product([...SPEND, ...SEND], OBJECT, STYLES), ([verb, object, style]) => {
    expect(gate(spell([verb, object], style), true)).toBe(SPEND.includes(verb) ? 'spend' : 'external_send');
  })).toBe((SPEND.length + SEND.length) * 16);
});

const press = { name: 'browser_press_key', gate: null };
const type = { name: 'browser_type', gate: null };
const ENTERS = ['Enter', 'enter', 'Return', 'NumpadEnter'];
const MODS = ['', 'Shift+', 'Control+', 'Meta+', 'cmd+', 'Alt+'];
const SUBMITTING = [...MODS.flatMap((m) => ENTERS.map((k) => m + k)), '\n', '\r', '\r\n', 'a\n', 'Control+k', 'Meta+d', 'Alt+s', 'cmd+enter'];
const FOCUS = [undefined, '- textbox "内容" [active] [ref=e1]', '- generic [focused] [ref=e1]:'];

it('能提交表单的按键，只要没声明「都不会」，都要过闸', () => {
  expect(everyOne(product(SUBMITTING, FOCUS, [undefined, 'send', 'unsure', 'spend']), ([key, focus, effect]) => {
    expect(gateOfCall(press, { key, effect }, focus), JSON.stringify(key)).toBeTruthy();
  })).toBe(SUBMITTING.length * 12);
});

it('焦点上说不出按的是什么时，空格会按下它，要过闸', () => {
  expect(everyOne(product([' ', 'Space', 'spacebar'], [undefined, '- button [active] [ref=e1]', '- button "" [focused] [ref=e1]'], [undefined, 'send', 'unsure']), ([key, focus, effect]) => {
    expect(gateOfCall(press, { key, effect }, focus), JSON.stringify([key, focus])).toBeTruthy();
  })).toBe(27);
});

// 快照里的子元素带缩进。
it('缩进在页面里的无名按钮得了焦点，按空格也要过闸', () => {
  expect(gateOfCall(press, { key: 'Space' }, '- generic [ref=e1]:\n  - button [active] [ref=e2]')).toBeTruthy();
});

it('焦点在付款按钮上时按什么键都算花钱', () => {
  expect(everyOne(product(['Enter', 'a', 'Tab', ' ', 'Space', '\n', 'Escape'], ['付款', '立即支付', 'Pay now', 'Checkout', 'Buy', '确认下单', '充值'], ['[active]', '[focused]'], [undefined, 'none']), ([key, label, mark, effect]) => {
    expect(gateOfCall(press, { key, effect }, `- textbox "x" [ref=e1]\n  - button "${label}" ${mark} [ref=e2]`), `${label} ${key}`).toBe('spend');
  })).toBe(7 * 7 * 2 * 2);
});

it('往输入框里打带换行的字并逐键输入，或直接要求提交，都要过闸', async () => {
  let n = 0;
  await forAll((d) => {
    const newline = d.pick(['\n', '\r', '\r\n']);
    const text = d.text(['a', '好', ' ', '.'], 5) + newline + d.text(['b', '\n'], 3);
    return { text, slowly: d.bool(), line: d.pick([undefined, '- textbox "评论" [ref=e1]', '- combobox "问点什么" [ref=e1]', '- textbox [ref=e1]', '- button "好" [ref=e1]']), target: d.pick(['e1', 'div.editor']) };
  }, ({ text, slowly, line, target }) => {
    n++;
    expect(gateOfCall(type, { target, text, ...(slowly ? { slowly: true } : { submit: true }) }, line)).toBeTruthy();
  });
  expect(n).toBe(300);
});
