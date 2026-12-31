import type { MemoryListResponse } from '@yuan/shared/memory';
import { expect, test, vi } from 'vitest';
import { ownerPreferences } from '../../src/workers/brief.ts';
import { parseMemory } from '../../src/memory/format.ts';
import { boardClient } from '../helpers.ts';
import { forgetRig } from './memory-forget-rig.ts';
import { SLOW } from '../slow.ts';

vi.setConfig({ testTimeout: 30000 * SLOW });
function replaced(file = 'profile.md') {
  const f = forgetRig();
  const add = (text: string, src: string) => f.writer.editMemory(file, () => [{ type: 'add', section: '档案', status: 'stated', text, src: [src], at: '2026-11-07' }], { by: 'yuan', message: 'm', srcEventIds: [src] }).itemIds[0] as string;
  const a = add('住在旧城', f.heard('我住旧城').event_id);
  const later = f.heard('我搬家了').event_id; const b = add('住在暗号甲城', later);
  f.writer.editMemory(file, () => [{ type: 'supersede', id: a, by: b }], { by: 'yuan', message: 'm', srcEventIds: [later] });
  const dangling = () => {
    const items = f.writer.memoryFiles().flatMap(x => parseMemory(x.text).items);
    return items.filter(i => i.supersededBy && !items.some(j => j.id === i.supersededBy)).map(i => i.text);
  };
  expect(dangling()).toEqual([]);
  return { ...f, b, dangling, items: () => parseMemory(f.writer.readMemory(file).text).items };
}

test('忘掉新说法后，没有条目指向已经不存在的取代者', () => {
  const f = replaced(); f.forget(['暗号甲']);
  expect(f.items().some(i => i.id === f.b)).toBe(false);
  expect(f.dangling()).toEqual([]);
});

// 旧条是主人没让删的留底，留在文件里；看板和带给工人的偏好里都不能再冒出来。
test.each(['profile', 'preferences'] as const)('主人手删新说法那一行后，悬空的旧条在看板和召回里都不显示（%s）', async (kind) => {
  const f = replaced(`${kind}.md`); const now = f.writer.readMemory(`${kind}.md`);
  f.writer.replaceMemory(`${kind}.md`, now.hash, now.text.split('\n').filter(l => !l.includes(`m:${f.b} `)).join('\n'));
  expect(f.dangling()).toEqual(['住在旧城']);
  const client = await boardClient(f.dataDir, 8765, f.send);
  const board = await (await client('/api/memory/items')).json() as MemoryListResponse;
  expect(board[kind].map(i => i.text)).not.toContain('住在旧城');
  expect(ownerPreferences(f.writer.readMemory(`${kind}.md`).text)).not.toContain('住在旧城');
});
