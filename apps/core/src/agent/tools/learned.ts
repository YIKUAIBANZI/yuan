import { z } from 'zod';
import { markTold, pendingLearned, settleLearned, untold, type Learned, type SettleDeps } from '../../dream/learned.ts';
import { dataBlock } from '../data.ts';
import type { YuanTool } from '../types.ts';

// 主人说话时 id 常带着前缀 L（照着那段字里的 [L12] 念），两种都收。
const undoArgs = z.strictObject({ id: z.union([z.number().int().positive(), z.string().trim().regex(/^L?\d+$/i)]) });
const say = (text: string) => ({ content: [{ type: 'text' as const, text }], details: { text } });
const result = (details: unknown) => ({ content: [{ type: 'text' as const, text: dataBlock('tool_result', JSON.stringify(details)) }], details });

export function learnedTools(deps: SettleDeps & { turnId: string; now: () => Date }): YuanTool[] {
  return [{
    name: 'list_learned', label: '看学到的',
    description: '看你最近学到、改掉的东西，只读。learned 是还没告诉主人的，晨报里给几条带几条；told 是告诉过、还能撤或等他点的，他回头要撤哪条时在这里找编号，不用再说一遍。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    execute: async () => {
      const rows = untold(deps.ledger, { now: deps.now() });
      const told = pendingLearned(deps.ledger, deps.now());
      if (!rows.length && !told.length) return say('没有要说的');
      markTold(deps.ledger, rows.map((r) => r.id), deps.turnId);
      const view = (r: Learned) => ({ id: r.id, line: r.line, action: r.action });
      return result({ learned: rows.map(view), ...(told.length && { told: told.map(view) }) });
    },
  }, {
    name: 'undo_learned', label: '撤学到的',
    description: '主人说你学到的某一条不对、要撤时用，id 是那条的编号；手上没有编号先调 list_learned。只照他的话调。',
    parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
    execute: async (_id, raw) => {
      const p = undoArgs.safeParse(raw);
      if (!p.success) return say('参数不对：id 是那条的编号，比如 12 或 L12。');
      const id = Number(String(p.data.id).replace(/^L/i, ''));
      const r = settleLearned(deps, id, 'undo');
      if ('error' in r) return say(r.error);
      return result({ ok: true, id });
    },
  }];
}
