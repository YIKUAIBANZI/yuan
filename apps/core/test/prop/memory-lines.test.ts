import { expect, test, vi } from 'vitest';
import { forgetLines } from '../../src/memory/forget.ts';
import { parseMemory } from '../../src/memory/format.ts';
import { everyOne, product } from './kit.ts';
import { forgetRig } from './memory-forget-rig.ts';
import { SLOW } from '../slow.ts';

vi.setConfig({ testTimeout: 30000 * SLOW });
const ITEM = '- a <!-- m:A src:evt-1 at:d by:yuan -->';
const UNITS = [ITEM, '\n', '\r', '\r\n', 'x'];
function* texts(units: string[]) { for (let n = 0; n <= 6; n++) for (const t of product(...Array.from({ length: n }, () => units))) yield t.join(''); if (units.length === 0) yield ''; }
const agree = (text: string) => { const lines = forgetLines(text); let n = 0; for (const item of parseMemory(text).items.filter(i => i.id)) { n++; expect(lines[item.lineIndex], JSON.stringify(text)).toContain(`m:${item.id}`); } return n; };

test('没有孤立回车的文本里，条目下标两边一致', () => {
  let items = 0; let n = 0;
  for (const text of texts(UNITS.filter(u => u !== '\r'))) if (!/\r(?!\n)/.test(text)) { n++; items += agree(text); }
  expect(n).toBe(5461);
  expect(items).toBeGreaterThan(1000);
});

test('任何文本里条目下标两边都一致', () => { everyOne(texts(UNITS), agree); });

test('文件里有孤立回车时，按来源忘掉删的仍是那一条派生行', () => {
  const f = forgetRig(); const gone = f.heard('暗号甲'); const kept = f.heard('别的事');
  const line = (id: string, text: string, src: string) => `- ${text} <!-- m:${id} src:${src} at:2026-11-07 by:yuan -->`;
  f.writer.replaceMemory('profile.md', f.writer.readMemory('profile.md').hash,
    `旧文本\r贴进来的\n${line('D', '派生的事', gone.event_id)}\n${line('K', '要留的事', kept.event_id)}\n`);
  f.forget(['暗号甲']);
  const text = f.writer.readMemory('profile.md').text;
  expect({ derived: text.includes('派生的事'), kept: text.includes('要留的事') }).toEqual({ derived: false, kept: true });
});

