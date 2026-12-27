import { expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Markdown } from '../src/markdown.tsx';

const html = (text: string) => renderToStaticMarkup(createElement(Markdown, { text }));

it('提醒块排成一张卡，标题是给主人看的话；普通引用不变', () => {
  expect(html('> [!IMPORTANT]\n> 去开通账号')).toContain('<aside class="md-alert" data-tone="act"><strong class="md-alert-title">要你处理</strong><p>去开通账号</p></aside>');
  expect(html('> [!NOTE]\n> 三月到期')).toContain('你该知道');
  expect(html('> 一句引用')).toContain('<blockquote>');
});
it('勾选清单分得出验过和没验的', () => {
  const out = html('- [x] 跑了单测\n- [ ] 没试方言\n- 普通一条');
  expect(out).toContain('<li data-check="done">跑了单测</li>'); expect(out).toContain('<li data-check="open">没试方言</li>'); expect(out).toContain('<li>普通一条</li>');
});
it('整列都是数字的靠右，混着字的和头一列不动', () => {
  const out = html('| 引擎 | 错字率 | 备注 |\n| --- | --- | --- |\n| 1000 | **8.4%** | 快 |\n| 5000 | 4.1% | 3 天后到期就要换 |');
  expect(out.match(/<th(?: [^>]*)?>/g)).toEqual(['<th>', '<th data-right="true">', '<th>']);
});
it('写给写的人看的注释不排出来；代码标语言', () => {
  expect(html('<!-- 照着\n写 -->\n# 结论')).not.toContain('照着');
  expect(html('```bash\necho "a"\n```')).toContain('<span class="md-lang">bash</span>');
});
