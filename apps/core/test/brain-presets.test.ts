import { MODEL_APIS } from '@yuan/shared';
import { expect, it } from 'vitest';
import { presetIcon } from '../src/agent/brain/preset-icons.ts';
import { MODEL_PRESETS } from '../src/agent/brain/presets.ts';

it('预置每家都填得进表单：接口格式是认得的、地址是 https 的完整网址、型号不重复', () => {
  expect(MODEL_PRESETS.length).toBeGreaterThan(0);
  for (const p of MODEL_PRESETS) {
    expect(MODEL_APIS, p.label).toContain(p.api);
    expect(new URL(p.url).protocol, p.label).toBe('https:');
    expect(p.url.endsWith('/'), p.label).toBe(false);
    expect(p.models.length, p.label).toBeGreaterThan(0);
    expect(new Set(p.models.map((m) => m.id)).size, p.label).toBe(p.models.length);
  }
  expect(new Set(MODEL_PRESETS.map((p) => p.id)).size).toBe(MODEL_PRESETS.length);
});

it('型号来自 pi-ai 的目录：不带日期快照，套餐专用的地址不出现', () => {
  const ids = MODEL_PRESETS.flatMap((p) => p.models.map((m) => m.id));
  expect(ids.filter((id) => /-(\d{8}|\d{4}-\d{2}-\d{2})$/.test(id))).toEqual([]);
  expect(MODEL_PRESETS.filter((p) => /coding|token-plan/.test(p.url))).toEqual([]);
  // 通义那家只列它自己的型号，目录里同一个套餐下别家的不混进来。
  expect(MODEL_PRESETS.find((p) => p.id === 'qwen')?.models.every((m) => m.id.startsWith('qwen'))).toBe(true);
});

it('预置每家都有图标：自带的直接给 data:，Anthropic 和 OpenAI 借本机那两家在登记处的地址', () => {
  for (const p of MODEL_PRESETS) {
    const borrowed = p.id === 'anthropic' || p.id === 'openai';
    expect(presetIcon(p.id), p.label).toMatch(borrowed ? /^\/api\/brain\/icons\/[\w.-]+$/ : /^data:image\/svg\+xml,%3Csvg/);
  }
});
