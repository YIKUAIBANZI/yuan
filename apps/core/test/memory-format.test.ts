import { expect, it } from 'vitest';
import { memoryId, parseMemory, promptText, serializeMemory } from '../src/memory/format.ts';

it('frontmatter、小节、中文及无注释手写行逐字节往返（含 CRLF 和末尾无换行）', () => {
  const text = '---\r\nname: 元\r\naliases: [元, YUAN]\r\n---\r\n## 偏好\r\n- [stated] 默认中文 <!-- m:01JC2 src:evt-a,evt-b at:2026-11-07 by:yuan -->\r\n- 手写：不要改这行  \r\n- [clue] 手写线索';
  const doc = parseMemory(text);
  expect(doc.frontmatter).toContain('name: 元');
  expect(doc.items[0]).toMatchObject({ section: '偏好', status: 'stated', text: '默认中文', id: '01JC2', src: ['evt-a', 'evt-b'], at: '2026-11-07', by: 'yuan', lineIndex: 5 });
  expect(doc.items.slice(1).every(item => item.by === 'human' && item.id === undefined)).toBe(true);
  expect(serializeMemory(doc)).toBe(text);
});
it('superseded→ 保留指针，旧规格缺省 by 和 at 仍可读取', () => {
  const text = '## 决策\n- [superseded→01NEW] 旧决定 <!-- m:01OLD src:evt-a at:2026-11-02 -->\n- [proposed] 建议 <!-- m:01NEW src:evt-b by:yuan -->\n';
  const doc = parseMemory(text);
  expect(doc.items[0]).toMatchObject({ status: 'superseded→01NEW', supersededBy: '01NEW', text: '旧决定' });
  expect(serializeMemory(doc)).toBe(text);
});
it('生成 26 位大写 ULID 风格 id，不重复', () => {
  const ids = Array.from({ length: 200 }, () => memoryId());
  expect(ids.every(id => /^[0-9A-HJKMNP-TV-Z]{26}$/.test(id))).toBe(true);
  expect(new Set(ids).size).toBe(ids.length);
});

it('给模型看的正文：去掉文件头、出处注释、作废条目和空行；主人说过的不带标记，元提的带；标题和手写行原样', () => {
  const text = '---\nname: 元\n---\n## 偏好\n\n- [stated] 默认中文 <!-- m:A1 src:evt-a at:2026-11-07 by:yuan -->\n- [confirmed] 提交信息用中文 <!-- m:A2 by:banz -->\n- [proposed] 回复短一点 <!-- m:A3 by:yuan -->\n- [superseded→A2] 提交信息用英文 <!-- m:A0 by:banz -->\n主人自己写的一段话\n  - 缩进的手写项\n### 小节';
  const out = promptText(text);
  expect(out.split('\n').slice(0, 4)).toEqual(['## 偏好', '- 默认中文', '- 提交信息用中文', '- [proposed] 回复短一点']);
  expect(out).toContain('主人自己写的一段话');
  expect(out).toContain('缩进的手写项');
  expect(out).toContain('### 小节');
  for (const gone of ['name: 元', '<!--', '提交信息用英文', '\n\n']) expect(out).not.toContain(gone);
});
