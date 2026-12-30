import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { redact } from '../src/memory/redact.ts';
import { boundarySamples, normalSamples, secretSamples } from './fixtures/redaction-samples.ts';

it.each(secretSamples)('规则 $kind：假密钥完整替换 $value', ({ kind, value }) => {
  const result = redact(`前文 ${value} 后文`);
  // 未闭合 PEM 必须吞到文本末尾，因此单独核对其末四位。
  const original = value.includes('NO END') ? `${value} 后文` : value;
  expect(result.text).not.toContain(value);
  expect(result.text).toContain(`[已脱敏：疑似密钥 ****${original.slice(-4)}]`);
  expect(result.hits).toEqual([{ kind, length: original.length,
    tailHash: createHash('sha256').update(original.slice(-4)).digest('hex').slice(0, 12) }]);
});
it.each(normalSamples)('正常消息零误伤：%s', text => {
  expect(redact(text)).toEqual({ text, hits: [] });
});
it.each(boundarySamples)('误伤边界不改动：%s', text => {
  expect(redact(text)).toEqual({ text, hits: [] });
});

it('路径里夹着的高熵段只遮那一段，路径其余部分保留', () => {
  const secret = 'Ab3dEf7hJk9mNp2qRs5tUv8wXy0zC4gL';
  expect(redact(`see /tmp/x/${secret}/file`).text).toBe('see /tmp/x/[已脱敏：疑似密钥 ****C4gL]/file');
});

it('正常样本恰好 51 条；相邻密钥分别审计，重复过滤幂等', () => {
  expect(normalSamples).toHaveLength(51);
  const result = redact(`${secretSamples[0]?.value} ${secretSamples[1]?.value}`);
  expect(result.hits).toHaveLength(2);
  expect(redact(result.text)).toEqual({ text: result.text, hits: [] });
});
