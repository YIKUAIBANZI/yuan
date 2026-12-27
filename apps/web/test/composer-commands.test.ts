import { describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { detectTrigger, type CommandsResponse } from '@yuan/shared';
import { Composer } from '../src/composer.tsx';
import { QuotedText } from '../src/quoted-text.tsx';
import {
  applySuggestion,
  buildSuggestions,
  composeSubmission,
  computeGhost,
  groupSuggestions,
  inlineHighlightSegments,
  atomicBackspace,
} from '../src/composer-commands.ts';

const catalog: CommandsResponse = {
  commands: [
    { name: 'pulse', label: '主动开关', description: '开关主动模式', kind: 'action', hint: 'on | off', options: [{ value: 'on', label: '开启' }, { value: 'off', label: '关闭' }] },
    { name: 'stop', label: '停止', description: '停止当前这一轮', kind: 'action' },
    { name: 'reframe', label: 'reframe', description: '术语重构', kind: 'skill' },
  ],
  participants: [
    { id: '文案官', label: '文案官', kind: 'bot', description: '润色文案', models: [] },
    {
      id: 'antigravity',
      label: 'Antigravity',
      kind: 'worker',
      description: 'Antigravity',
      models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'high'] }],
    },
  ],
};

type Elem = ReactElement<{ children?: unknown; role?: string; [k: string]: unknown }>;
function flatten(node: unknown): Elem[] {
  if (!node || typeof node !== 'object') return [];
  if (Array.isArray(node)) return node.flatMap(flatten);
  const el = node as Elem;
  if (el.type === Composer) return [el, ...flatten(Composer(el.props as never))];
  return [el, ...flatten(el.props?.children)];
}

function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error('expected value');
  return value;
}

describe('composer-commands 纯函数与交互状态机', () => {
  it('按分组返回候选并支持模糊匹配与三段式参数推进', () => {
    const t0 = detectTrigger('/', 1, catalog);
    const groups = groupSuggestions(buildSuggestions(t0, catalog));
    expect(groups.map((g) => g.title)).toEqual(['快捷命令', '技能']);

    const skillTrigger = must(detectTrigger('请 /ref', 6, catalog));
    const skillItem = must(buildSuggestions(skillTrigger, catalog)[0]);
    const afterSkill = applySuggestion('请 /ref', skillTrigger, skillItem);
    expect(afterSkill.draft).toBe('请 /reframe ');
    const first = '你派@ag';
    const wTrigger = must(detectTrigger(first, first.length, catalog));
    const step1 = applySuggestion(first, wTrigger, must(buildSuggestions(wTrigger, catalog)[0]));
    expect(step1.draft).toBe('你派@antigravity ');
    const mDraft = `${step1.draft}neno`;
    const mTrigger = must(detectTrigger(mDraft, mDraft.length, catalog));
    const step2 = applySuggestion(mDraft, mTrigger, must(buildSuggestions(mTrigger, catalog)[0]));
    const eDraft = `${step2.draft}h`;
    const eTrigger = must(detectTrigger(eDraft, eDraft.length, catalog));
    const step3 = applySuggestion(eDraft, eTrigger, must(buildSuggestions(eTrigger, catalog)[0]));
    expect(step3.draft).toBe('你派@antigravity gemini-4-neon high ');
    expect(atomicBackspace(step3.draft, step3.cursor, catalog)).toEqual({ draft: '你派', cursor: 2 });
    expect(atomicBackspace('请@文案官 写', 6, catalog)).toEqual({ draft: '请写', cursor: 1 });
    expect(inlineHighlightSegments(step3.draft, catalog).some(s => s.kind === 'mention')).toBe(true);
    const sub = composeSubmission(`  ${step3.draft}修代码`, catalog);
    const entity = must(sub.entities[0]);
    expect(sub.text.slice(entity.offset, entity.offset + entity.length)).toBe('@antigravity gemini-4-neon high');

  });

  it('引用正文中的实体保持原位高亮', () => {
    const text = '> 引用\n请 @文案官 写公告';
    const offset = text.indexOf('@文案官');
    const tree = flatten(QuotedText({ text, entities: [{ type: 'mention', offset, length: 4, target: '文案官', target_kind: 'bot' }] }));
    expect(tree.find(e => e.props.className === 'msg-entity')?.props.children).toBe('@文案官');
  });

  it('乱序及重叠实体按顺序渲染且不重复正文', () => {
    const text = '@甲 和 @乙';
    const entities = [
      { type: 'mention' as const, offset: 5, length: 2, target: '乙', target_kind: 'bot' as const },
      { type: 'mention' as const, offset: 0, length: 2, target: '甲', target_kind: 'bot' as const },
      { type: 'mention' as const, offset: 1, length: 2, target: '重叠', target_kind: 'bot' as const },
    ];
    const html = renderToStaticMarkup(QuotedText({ text, entities }));
    expect(html.replace(/<[^>]*>/g, '')).toBe(text);
    expect(html.match(/class="msg-entity"/g)).toHaveLength(2);
  });

  it('单行行内灰字补全（Ghost Text）支持前缀补齐与模糊提示，多行自动隐藏', () => {
    const t1 = must(detectTrigger('/pul', 4, catalog));
    const item1 = buildSuggestions(t1, catalog)[0];
    expect(computeGhost('/pul', 4, t1, item1)).toEqual({ prefix: '/pul', suffix: 'se' });

    const t2 = must(detectTrigger('@antigravity neno', 17, catalog));
    const item2 = buildSuggestions(t2, catalog)[0];
    expect(computeGhost('@antigravity neno', 17, t2, item2)).toEqual({ prefix: '@antigravity neno', suffix: ' → gemini-4-neon' });

    expect(computeGhost('第一行\n/pul', 8, detectTrigger('第一行\n/pul', 8, catalog), item1)).toBeNull();
  });

  it('按模型名搜到 API 工人，补全和提交仍使用原标识', () => {
    const id = 'api-8705afc9';
    const label = 'qwen4-max';
    const apiCatalog: CommandsResponse = { commands: [], participants: [
      { id, label: id, kind: 'worker', description: `子 agent · ${label}`, default_model: id, models: [{ id, label, efforts: [] }] },
    ] };
    const draft = '@qwen';
    const workerTrigger = must(detectTrigger(draft, draft.length, apiCatalog));
    const worker = must(buildSuggestions(workerTrigger, apiCatalog)[0]);
    expect(worker).toMatchObject({ description: `子 agent · ${label}`, badge: label, value: id });
    const selected = applySuggestion(draft, workerTrigger, worker);
    expect(selected.draft).toBe(`@${id} `);

    const modelTrigger = must(detectTrigger(selected.draft, selected.cursor, apiCatalog));
    const model = must(buildSuggestions(modelTrigger, apiCatalog)[0]);
    expect(model).toMatchObject({ label, value: id });
    const picked = applySuggestion(selected.draft, modelTrigger, model);
    const mention = `@${id} ${id}`;
    expect(composeSubmission(`${picked.draft}总结进展`, apiCatalog)).toEqual({
      text: `${mention} 总结进展`,
      entities: [{ type: 'mention', offset: 0, length: mention.length, target: id, target_kind: 'worker', model: id }],
    });
  });

  it('Composer 渲染 WAI-ARIA Combobox、aria-activedescendant、Ghost Text 与芯片（无 hook 仍可直调）', () => {
    const items = buildSuggestions(detectTrigger('/ref', 4, catalog), catalog);
    const tree = flatten(Composer({
      away: false, below: false, live: true, onLatest: vi.fn(),
      reply: null, onClearReply: vi.fn(), steerTitle: null, onClearSteer: vi.fn(),
      above: null, waiting: false, onSubmit: vi.fn(), dropOver: false,
      files: [], folders: [], onRemoveFile: vi.fn(), onRemoveFolder: vi.fn(), onFiles: vi.fn(),
      textareaRef: { current: null }, label: '写消息', placeholder: '',
      draft: '/ref', onDraft: vi.fn(), onKeyDown: vi.fn(), onPaste: vi.fn(),
      locating: false, working: false, onStop: vi.fn(), onMic: vi.fn(),
      capsule: null, error: '',
      highlights: [{ text: '/reframe', kind: 'skill' }],
      commandMenu: {
        open: true,
        listboxId: 'lb-1',
        activeId: 'lb-1-cmd-skill-reframe',
        activeIndex: 0,
        groups: groupSuggestions(items),
        onPick: vi.fn(),
        onHover: vi.fn(),
      },
      ghost: { prefix: '/ref', suffix: 'rame' },
    }));

    const textarea = tree.find((e) => e.type === 'textarea');
    expect(textarea?.props.role).toBe('combobox');
    expect(textarea?.props['aria-expanded']).toBe(true);
    expect(textarea?.props['aria-controls']).toBe('lb-1');
    expect(textarea?.props['aria-activedescendant']).toBe('lb-1-cmd-skill-reframe');

    const listbox = tree.find((e) => e.props.role === 'listbox');
    expect(listbox?.props.id).toBe('lb-1');
    const option = tree.find((e) => e.props.role === 'option');
    expect(option?.props['aria-selected']).toBe(true);

    const ghost = tree.find((e) => e.props.className === 'composer-backdrop');
    expect(ghost?.props['aria-hidden']).toBe('true');
    const chip = tree.find((e) => e.props.className === 'composer-hl');
    expect(chip).toBeDefined();
  });
});
