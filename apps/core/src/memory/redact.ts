import { createHash } from 'node:crypto';
import type { RedactionHit } from '@yuan/shared/memory';

function entropy(text: string): number {
  const counts = new Map<string, number>();
  for (const char of text) counts.set(char, (counts.get(char) ?? 0) + 1);
  return [...counts.values()].reduce((sum, count) => {
    const p = count / text.length;
    return sum - p * Math.log2(p);
  }, 0);
}

// 随机串里大小写、字母数字交替很频繁；驼峰标识符只在词首有一次小写→大写（大写→小写不计）。
function lowAlternation(value: string): boolean {
  const cls = (c: string) => /[a-z]/.test(c) ? 'l' : /[A-Z]/.test(c) ? 'u' : /[0-9]/.test(c) ? 'd' : '';
  let pairs = 0; let switches = 0;
  for (let i = 1; i < value.length; i += 1) {
    const a = cls(value[i - 1] ?? ''); const b = cls(value[i] ?? '');
    if (!a || !b) continue;
    pairs += 1; if (a !== b && !(a === 'u' && b === 'l')) switches += 1;
  }
  return pairs === 0 || switches / pairs < 0.25;
}

function highEntropy(value: string): boolean {
  return /[A-Z]/.test(value) && /[a-z]/.test(value) && /[0-9]/.test(value)
    && !/^[a-f0-9]+$/i.test(value) && entropy(value) >= 4 && !lowAlternation(value);
}

// 具体规则优先；PEM 整块不再被内部的高熵串拆成多个命中。
const RULES: [string, RegExp][] = [
  ['pem', /-----BEGIN ([A-Z ]*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/g],
  ['sk', /(?<![A-Za-z0-9])sk-[A-Za-z0-9._-]{17,}/g],
  // 火山方舟：编号全是小写十六进制，熵那条认不出。
  ['ark', /(?<![A-Za-z0-9])ark-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?:-[0-9a-z]+)?/g],
  ['aws', /AKIA[0-9A-Z]{16}/g],
  ['github', /(?:gh[posu]_|github_pat_)[A-Za-z0-9_]{20,}/g],
  ['slack', /xox[bpas]-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*/g],
  ['jwt', /eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g],
  ['entropy', /[A-Za-z0-9+/=_-]{32,}/g],
];

function secretsIn(kind: string, value: string): { value: string; at: number }[] {
  // sk-：前面要有词边界（risk-、task- 里的 sk- 不算），且带数字（sk-learn-tutorial 这类词组不算）。
  if (kind === 'sk') return /[0-9]/.test(value) ? [{ value, at: 0 }] : [];
  if (kind !== 'entropy') return [{ value, at: 0 }];
  // 含三个以上 / 的多半是路径：按 / 切开逐段判断，只遮住真像密钥的那段（base64 里偶尔一两个 / 不受影响）。
  const pieces = (value.match(/\//g) ?? []).length >= 3 ? [...value.matchAll(/[^/]+/g)].map(piece => ({ value: piece[0], at: piece.index })) : [{ value, at: 0 }];
  return pieces.filter(piece => piece.value.length >= 32 && highEntropy(piece.value));
}

type Secret = { start: number; end: number; kind: string };
/** 认出一批就切开，剩下的几截各自从头再认：紧挨着的密钥连成一串时，整串看哪条规则都对不齐。 */
function findSecrets(text: string, offset = 0): Secret[] {
  for (const [kind, pattern] of RULES) {
    const found = [...text.matchAll(pattern)].flatMap(match => secretsIn(kind, match[0]).map(s => ({ start: match.index + s.at, end: match.index + s.at + s.value.length })));
    if (!found.length) continue;
    const out: Secret[] = []; let previous = 0;
    for (const { start, end } of found) {
      out.push(...findSecrets(text.slice(previous, start), offset + previous), { start: offset + start, end: offset + end, kind });
      previous = end;
    }
    return [...out, ...findSecrets(text.slice(previous), offset + previous)];
  }
  return [];
}

export function redact(text: string): { text: string; hits: RedactionHit[] } {
  const hits: RedactionHit[] = [];
  let result = ''; let previous = 0;
  for (const range of findSecrets(text)) {
    const tail = text.slice(range.start, range.end).slice(-4);
    result += `${text.slice(previous, range.start)}[已脱敏：疑似密钥 ****${tail}]`;
    hits.push({ kind: range.kind, length: range.end - range.start,
      tailHash: createHash('sha256').update(tail).digest('hex').slice(0, 12) });
    previous = range.end;
  }
  return { text: result + text.slice(previous), hits };
}
