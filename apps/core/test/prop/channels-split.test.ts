import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, test } from 'vitest';
import type { Effect } from '@yuan/shared';
import type { ChannelManager } from '../../src/channels/manager.ts';
import { renderParts } from '../../src/channels/render.ts';
import { createSender } from '../../src/channels/sender.ts';
import { EffectDispatcher } from '../../src/ledger/effects.ts';
import { Ledger } from '../../src/ledger/db.ts';
import { forAll, product, type Draw } from './kit.ts';

const FORMATS = ['html', 'plain', 'whatsapp', 'markdown'] as const;
// 正文只用汉字，标记和网址只用别的字符：神谕就是「汉字一个不少、次序不变」。代码围栏单独成行：围栏后面跟的是语言名，不算正文。
const WORD = ['甲', '乙', '丙', '丁', '戊'];
const word = (d: Draw) => d.list((x) => x.pick(WORD), 1, 12).join('');
const piece = (d: Draw): string => {
  const w = word(d);
  return d.pick([w, `**${w}**`, `*${w}*`, `__${w}__`, `\`${w}\``, `[${w}](http://x.io/a?b=1&c="2")`, `${w}。`, `# ${w}`, `- ${w}`, `\n\`\`\`js\n${w} <&>\n\`\`\`\n`, w.repeat(30), '**', `\`${w}`, '[', '](', ' ', '<b>', '&']);
};
const reply = (d: Draw) => d.list((x) => piece(x) + x.pick(['', ' ', '\n', '\n\n', '\n---\n']), 1, 12).join('');
const words = (s: string) => [...s].filter((c) => WORD.includes(c)).join('');

test('切开的每段不超长，正文一个字不丢、次序不变', async () => {
  let cut = 0;
  await forAll((d) => ({ text: reply(d), format: d.pick(FORMATS), max: d.pick([d.int(50, 90), d.int(50, 400), d.int(50, 4096)]) }), ({ text, format, max }) => {
    const parts = renderParts(text, format, max);
    if (parts.length > 1) cut++;
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(max);
    expect(words(parts.join(''))).toBe(words(text));
  }, { runs: 600 });
  expect(cut).toBeGreaterThan(200);
});

/** 栈式核对标签：成对、嵌套不交叉，属性里没有裸的尖括号。 */
function wellFormed(html: string): boolean {
  const open: string[] = [];
  const rest = html.replace(/<(\/?)(b|i|code|pre|a)((?: [a-z]+="[^"<>]*")*)>/g, (_, close: string, tag: string) => {
    if (!close) open.push(tag); else if (open.pop() !== tag) open.push('!');
    return '';
  });
  return !open.length && !/[<>]/.test(rest);
}

test.fails('发给网页格式的每一段标签成对、属性里没有裸尖括号', async () => {
  await forAll((d) => ({ text: d.list((x) => x.pick([piece(x), '```c<T>\n甲\n```', '[甲](`x`)']), 1, 3).join('\n'), max: 4096 }), ({ text, max }) => {
    for (const p of renderParts(text, 'html', max)) expect(wellFormed(p), p).toBe(true);
  }, { runs: 400 });
});

const ledger = new Ledger(mkdtempSync(join(tmpdir(), 'yuan-prop-sender-')));
afterAll(() => ledger.close());

/** 一条发送走到底。ok 是第几次尝试适配器成不成。 */
async function deliver(ok: readonly boolean[], proactive: boolean) {
  ledger.db.exec('DELETE FROM effects; DELETE FROM chat_sys; DELETE FROM inbox_items; DELETE FROM deliveries');
  let calls = 0;
  const adapter = { send: async () => { if (!ok[calls++]) throw new Error('网络断了'); } };
  const manager = { sendable: () => true, adapter: () => adapter, target: () => ({ chat: 'c' }), connected: () => true } as unknown as ChannelManager;
  const dispatcher = new EffectDispatcher({ ledger, execute: createSender({ ledger, manager, emit() {}, log() {} }) as (e: Effect) => Promise<unknown>, backoffMs: [0, 0, 0, 0, 0] });
  ledger.db.prepare("INSERT INTO effects (id,op_id,kind,payload,status,created_at) VALUES ('eff','send:t','channel_send',?,'pending',?)")
    .run(JSON.stringify({ via: 'telegram', turn_id: 't', text: '你好', files: [], proactive }), new Date().toISOString());
  for (let i = 0; i < 20 && await dispatcher.runOnce(); i++);
  await dispatcher.close();
  return {
    calls,
    effect: ledger.db.prepare('SELECT status,attempts,result FROM effects').get() as { status: string; attempts: number; result: string },
    sys: (ledger.db.prepare('SELECT text FROM chat_sys').all() as { text: string }[]).map((r) => r.text),
    alerts: (ledger.db.prepare('SELECT COUNT(*) AS n FROM inbox_items').get() as { n: number }).n,
  };
}

test('每次尝试成败的任意组合下，发送都收成完成：成了记渠道，五次全败只留灰字不出告警', async () => {
  let n = 0; let allFailed = 0;
  const attempts = [false, true] as const;
  for (const [a, b, c, e, f, proactive] of product(attempts, attempts, attempts, attempts, attempts, attempts)) {
    const ok = [a, b, c, e, f];
    const first = ok.indexOf(true);
    const out = await deliver(ok, proactive);
    n++;
    expect(out.effect.status).toBe('done');
    expect(out.alerts).toBe(0);
    expect(out.calls).toBe(first < 0 ? 5 : first + 1);
    expect(JSON.parse(out.effect.result)).toEqual({ sent_via: first < 0 ? null : 'telegram' });
    expect(out.sys).toEqual(first < 0 ? ['哪个渠道都没发出去，只在这里'] : []);
    if (first < 0) allFailed++;
  }
  expect({ n, allFailed }).toEqual({ n: 64, allFailed: 2 });
});
