import { describe, expect, it } from 'vitest';
import { checkLines } from '../src/bot-role.tsx';
import { excerpt } from '../src/format.ts';

describe('资料卡上的摘要', () => {
  it('标题、注释、列表和强调的记号都不要，没标点的行用点隔开', () => {
    expect(excerpt('# 元\n\n你是元。\n<!-- 出厂\n说明 -->\n- **先说结论**\n- 用 `rg` 找\n1. 不讨好')).toBe('你是元。先说结论 · 用 rg 找 · 不讨好');
  });
  it('空的就是空的', () => { expect(excerpt('# 标题\n\n')).toBe(''); });
});

describe('交付前检查拆成一条一条', () => {
  it('去掉行首记号和空行，数字开头的正文不误伤', () => {
    expect(checkLines('- 数字对过\n\n2. 来源写全\n3 张图都能打开\n')).toEqual(['数字对过', '来源写全', '3 张图都能打开']);
  });
});
