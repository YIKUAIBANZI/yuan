import { describe, expect, it } from 'vitest';
import type { BrainResponse, BrainView } from '@yuan/shared';
import { botBrain, pickBrain, pickEffort, pickModel } from '../src/bot-brain.ts';

const deepseek: BrainView = {
  id: 'deepseek', kind: 'api', label: 'DeepSeek',
  models: [{ id: 'flash', label: 'deepseek-flash', efforts: [] }],
  pick: { model: 'flash', effort: null },
};
const codex: BrainView = {
  id: 'codex', kind: 'cli', label: 'Codex',
  models: [
    { id: 'gpt-a', label: 'GPT A', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
    { id: 'gpt-b', label: 'GPT B', efforts: ['low', 'high'] },
    { id: 'gpt-old', label: 'GPT Old', efforts: [], off: true },
    { id: 'gpt-star', label: 'GPT Star', efforts: [], starred: true },
  ],
  pick: { model: 'gpt-a', effort: 'high' },
  brain_pick: { model: 'gpt-b', effort: 'low' },
};
const data = (brains: BrainView[], order = brains.map(b => b.id)) => ({ brains, order, chain: order }) as unknown as BrainResponse;

describe('botBrain', () => {
  it('没挑、旧 core 不给都写跟元，元打头的是次序里第一家能用的', () => {
    const d = data([{ ...deepseek, unavailable: { reason: '没登录' } }, codex]);
    for (const pick of [null, undefined]) {
      const s = botBrain(pick, d);
      expect(s.head).toBeNull();
      expect(s.text).toBe('跟随元');
      expect(s.short).toBe('跟随元');
      expect(s.yuan?.id).toBe('codex');
    }
  });

  it('能挑的是连上、没停用的；挑的那家用不了就照跟元', () => {
    const off = { ...deepseek, off: true as const };
    const d = data([codex, off, { ...deepseek, id: 'down', unavailable: { reason: '没装' } }]);
    expect(botBrain(null, d).usable.map(b => b.id)).toEqual(['codex']);
    expect(botBrain(pickBrain('deepseek'), d).text).toBe('跟随元');
  });

  it('型号是默认时跟这家在模型页的默认走，不跟元当大脑专门挑的', () => {
    const s = botBrain(pickBrain('codex'), data([deepseek, codex]));
    expect(s.model).toBeNull();
    expect(s.using?.id).toBe('gpt-a');
    expect(s.text).toBe('Codex · GPT A · high');
    expect(s.short).toBe('Codex · GPT A');
  });

  it('挑了型号没挑档位用它自己的默认档位', () => {
    expect(botBrain({ brain: 'codex', model: 'gpt-a', effort: null }, data([codex])).text).toBe('Codex · GPT A · medium');
    expect(botBrain({ brain: 'codex', model: 'gpt-b', effort: 'low' }, data([codex])).text).toBe('Codex · GPT B · low');
  });

  it('能选的型号去掉停用的，常用的排前', () => {
    expect(botBrain(pickBrain('codex'), data([codex])).models.map(m => m.id)).toEqual(['gpt-star', 'gpt-a', 'gpt-b']);
  });

  it('没有档位的那家只写家和型号', () => {
    expect(botBrain(pickBrain('deepseek'), data([codex, deepseek])).text).toBe('DeepSeek · deepseek-flash');
  });
});

describe('pick*', () => {
  const s = botBrain({ brain: 'codex', model: 'gpt-a', effort: 'high' }, data([codex]));
  it('点一家是这家的默认', () => {
    expect(pickBrain('codex')).toEqual({ brain: 'codex', model: null, effort: null });
  });
  it('换型号档位尽量留着，没这一档回到它的默认，默认型号不带档位', () => {
    expect(pickModel(s, codex.models[1] ?? null)).toEqual({ brain: 'codex', model: 'gpt-b', effort: 'high' });
    const low = botBrain({ brain: 'codex', model: 'gpt-a', effort: 'medium' }, data([codex]));
    expect(pickModel(low, codex.models[1] ?? null)).toEqual({ brain: 'codex', model: 'gpt-b', effort: null });
    expect(pickModel(s, null)).toEqual({ brain: 'codex', model: null, effort: null });
  });
  it('点档位落在实际用的型号上', () => {
    expect(pickEffort(botBrain(pickBrain('codex'), data([codex])), 'low')).toEqual({ brain: 'codex', model: 'gpt-a', effort: 'low' });
  });
});
