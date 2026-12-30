import { expect, test } from 'vitest';
import { redact } from '../../src/memory/redact.ts';
import { forAll, type Draw } from './kit.ts';

const WORDS = ['memory', 'writer', 'archive', 'consolidate', 'schedule', 'ledger', 'proposal', 'channel', 'worker', 'snapshot', 'board', 'session'];
const cap = (w: string) => w.charAt(0).toUpperCase() + w.slice(1);
const times = <T>(d: Draw, min: number, max: number, make: () => T) => Array.from({ length: d.int(min, max) }, make);
const camel = (d: Draw) => d.pick(WORDS) + times(d, 4, 7, () => cap(d.pick(WORDS))).join('') + (d.bool() ? String(d.int(1, 9)) : '');
const CLEAN: Record<string, (d: Draw) => string> = {
  驼峰: camel,
  路径: d => `/Users/banz/Desktop/${times(d, 3, 6, () => d.bool() ? camel(d) : `${cap(d.pick(WORDS))}-v${d.int(1, 9)}`).join('/')}.ts`,
  短段路径: d => `apps/Core2/src/${times(d, 4, 8, () => `${cap(d.pick(WORDS))}${d.int(0, 9)}`).join('/')}`,
  版本路径: d => `${d.pick(['src', 'opt', 'var'])}/${times(d, 12, 16, () => d.pick(['v2', 'Io', 'x86', 'Db9', 'K8s', 'Ui', 'm3', 'Qa7', 'e2e', 'R4z'])).join('/')}`,
  连词: d => `${d.pick(['risk', 'task', 'desk', 'Ask'])}-${times(d, 3, 5, () => d.pick(WORDS)).join('-')}-${d.int(2020, 2030)}`,
  词组: d => `sk-${times(d, 3, 5, () => d.pick(WORDS)).join('-')}`,
  哈希: d => times(d, 32, 64, () => d.pick([...'0123456789abcdef'])).join(''),
};
const ALNUM = [...'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'];
const chars = (d: Draw, n: number, from = ALNUM) => times(d, n, n, () => d.pick(from)).join('');
const DIGITS = [...'0123456789']; const UPPER = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'];
/** 大写、小写、数字轮着来：不靠前缀也一眼像密钥。 */
const noisy = (d: Draw) => times(d, 14, 18, () => d.pick(UPPER) + d.pick([...'abcdefghijklmnopqrstuvwxyz']) + d.pick(DIGITS)).join('');
const SECRET: ((d: Draw) => string)[] = [
  d => `sk-${chars(d, 4, DIGITS)}${chars(d, 24)}`,
  d => `AKIA${chars(d, 16, [...UPPER, ...DIGITS])}`,
  d => `ghp_${chars(d, 32)}`,
  d => `xoxb-${chars(d, 11, DIGITS)}-${chars(d, 20)}`,
  d => `eyJ${chars(d, 20)}.${chars(d, 30)}.${chars(d, 30)}`,
  d => `-----BEGIN PRIVATE KEY-----\n${chars(d, 64)}\n-----END PRIVATE KEY-----`,
  noisy,
];
const sentence = (d: Draw) => {
  const kinds = times(d, 1, 5, () => d.pick(Object.keys(CLEAN)));
  return { kinds, parts: kinds.map(k => (CLEAN[k] as (d: Draw) => string)(d)), join: d.pick([' ', '，', '\n', ' 和 ']) };
};

test('驼峰名、路径、带 sk- 的词和十六进制哈希原样通过', async () => {
  const seen: Record<string, number> = {};
  await forAll(sentence, ({ kinds, parts, join }) => {
    for (const k of kinds) seen[k] = (seen[k] ?? 0) + 1;
    const text = parts.join(join);
    expect(redact(text)).toEqual({ text, hits: [] });
  });
  expect(Object.keys(seen).sort()).toEqual(Object.keys(CLEAN).sort());
  expect(Math.min(...Object.values(seen))).toBeGreaterThan(50);
});

test('插进正常文字里的假密钥整段换掉，别的字不动，再脱一次不变', async () => {
  let runs = 0;
  const seen = new Set<number>();
  await forAll(d => { const kind = d.int(0, SECRET.length - 1); return { kind, secret: (SECRET[kind] as (d: Draw) => string)(d), before: sentence(d), after: sentence(d) }; }, ({ kind, secret, before, after }) => {
    runs++; seen.add(kind);
    const head = `${before.parts.join(before.join)} `; const tail = ` ${after.parts.join(after.join)}`;
    const once = redact(head + secret + tail);
    expect(once.text).toBe(`${head}[已脱敏：疑似密钥 ****${secret.slice(-4)}]${tail}`);
    expect(once.hits).toHaveLength(1);
    expect(redact(once.text)).toEqual({ text: once.text, hits: [] });
  });
  expect(runs).toBe(300);
  expect(seen.size).toBe(SECRET.length);
});
