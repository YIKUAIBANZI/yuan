import { useCallback, useEffect, useRef, useState } from 'react';
import {
  detectTrigger,
  parseCommandInput,
  findModel,
  findParticipant,
  MAIN_CONV,
  rankMatches,
  type CommandsResponse,
  type MessageEntity,
  type TriggerContext,
} from '@yuan/shared';
import type { BoardRead } from './task-thread.tsx';

export type SuggestionItem = {
  id: string;
  group: string;
  label: string;
  description?: string;
  badge?: string;
  value: string;
  kind: 'action' | 'skill' | 'acp' | 'command_arg' | 'bot' | 'worker' | 'model' | 'effort';
  /** 仅 model / effort 槽位携带，用于选中后回溯整段 @target。 */
  target?: string;
  model?: string;
  advance?: boolean;
};

export type SuggestionGroup = { title: string; items: SuggestionItem[] };
export type GhostPreview = { prefix: string; suffix: string };

const EMPTY_CATALOG: CommandsResponse = { commands: [], participants: [] };

const GROUP_ORDER: Record<string, number> = { '快捷命令': 0, '技能': 1, 'Agent 命令': 2, '专岗': 3, '工人': 4, '参数': 5, '模型': 6, '思考档位': 7 };

/** 根据光标处的触发上下文与服务端目录，生成模糊匹配排序后的分组候选。 */
export function buildSuggestions(trigger: TriggerContext | null, catalog: CommandsResponse): SuggestionItem[] {
  if (!trigger) return [];

  if (trigger.kind === 'command') {
    const matched = rankMatches(trigger.inline ? catalog.commands.filter(c => c.kind === 'skill') : catalog.commands, trigger.query, (c) => ({ primary: c.name, aliases: [c.label, c.description] }));
    const items: SuggestionItem[] = matched.map((c) => ({
      id: `cmd-${c.kind}-${c.name}`,
      group: c.kind === 'action' ? '快捷命令' : c.kind === 'skill' ? '技能' : 'Agent 命令',
      label: `/${c.name}`,
      description: c.description,
      ...(c.hint ? { badge: c.hint } : c.label !== c.name ? { badge: c.label } : {}),
      value: c.name,
      kind: c.kind,
      advance: c.kind === 'acp' || Boolean(c.options?.length || c.hint),
    }));
    // 空查询按组展示；有查询时保留模糊得分顺序但仍按组聚合，避免分组散碎。
    return items.sort((a, b) => (GROUP_ORDER[a.group] ?? 9) - (GROUP_ORDER[b.group] ?? 9));
  }

  if (trigger.kind === 'command_arg') {
    const cmd = catalog.commands.find((c) => c.name.toLowerCase() === trigger.command.toLowerCase());
    if (!cmd?.options?.length) return [];
    const matched = rankMatches(cmd.options, trigger.query, (o) => ({ primary: o.value, aliases: o.label ? [o.label] : [] }));
    return matched.map((o) => ({
      id: `arg-${cmd.name}-${o.value}`,
      group: '参数',
      label: o.value,
      ...(o.label ? { description: o.label } : {}),
      value: o.value,
      kind: 'command_arg',
    }));
  }

  if (trigger.kind === 'participant') {
    const matched = rankMatches(catalog.participants, trigger.query, (p) => ({ primary: p.id, aliases: [p.label, p.description] }));
    const items: SuggestionItem[] = matched.map((p) => {
      const modelLabel = p.models.find(m => m.id === p.id && m.id === p.default_model)?.label ?? p.default_model;
      const badge = p.label !== p.id ? p.label : modelLabel;
      return {
        id: `part-${p.kind}-${p.id}`,
        group: p.kind === 'bot' ? '专岗' : '工人',
        label: `@${p.id}`,
        description: p.description,
        ...(badge && { badge }),
        value: p.id,
        kind: p.kind,
        advance: p.kind === 'worker' && p.models.length > 0,
      };
    });
    return items.sort((a, b) => (GROUP_ORDER[a.group] ?? 9) - (GROUP_ORDER[b.group] ?? 9));
  }

  if (trigger.kind === 'model') {
    const target = findParticipant(catalog, trigger.target);
    if (!target || target.models.length === 0) return [];
    const matched = rankMatches(target.models, trigger.query, (m) => ({ primary: m.id, aliases: [m.label] }));
    return matched.map((m) => ({
      id: `model-${target.id}-${m.id}`,
      group: '模型',
      label: m.id === target.id ? m.label : m.id,
      ...(m.id !== target.id && m.label !== m.id ? { description: m.label } : {}),
      ...(m.efforts.length ? { badge: m.efforts.join('/') } : {}),
      value: m.id,
      kind: 'model',
      target: target.id,
      advance: m.efforts.length > 0,
    }));
  }

  const target = findParticipant(catalog, trigger.target);
  const model = target ? findModel(target, trigger.model) : undefined;
  if (!target || !model || model.efforts.length === 0) return [];
  const matched = rankMatches(model.efforts, trigger.query, (e) => ({ primary: e }));
  return matched.map((e) => ({
    id: `effort-${target.id}-${model.id}-${e}`,
    group: '思考档位',
    label: e,
    value: e,
    kind: 'effort',
    target: target.id,
    model: model.id,
  }));
}

export function groupSuggestions(items: SuggestionItem[]): SuggestionGroup[] {
  const groups: SuggestionGroup[] = [];
  for (const item of items) {
    const last = groups.at(-1);
    if (last && last.title === item.group) last.items.push(item);
    else groups.push({ title: item.group, items: [item] });
  }
  return groups;
}

/** 单行命令头的行内灰字补全预览（Ghost Text）：仅单行且光标在末尾时显示。 */
export function computeGhost(draft: string, cursor: number, trigger: TriggerContext | null, top: SuggestionItem | undefined): GhostPreview | null {
  if (!trigger || !top || draft.includes('\n') || cursor !== draft.length) return null;
  const q = trigger.query;
  const v = top.value;
  if (q === '') {
    // 刚打出 `/`、`@` 或空格进入下一槽位时，直接用淡灰字预演首选值。
    return { prefix: draft, suffix: v };
  }
  if (v.toLowerCase().startsWith(q.toLowerCase())) {
    const tail = v.slice(q.length);
    return tail ? { prefix: draft, suffix: tail } : null;
  }
  // 缩写或拼写容错命中（如 neno → neon、ag → antigravity）：在光标后给轻提示。
  return { prefix: draft, suffix: ` → ${v}` };
}

export type HighlightSegment = { text: string; kind?: 'mention' | 'skill' };

export function applySuggestion(draft: string, trigger: TriggerContext, item: SuggestionItem): { draft: string; cursor: number } {
  const inserted = item.kind === 'action' || item.kind === 'acp' ? `/${item.value}${item.advance ? ' ' : ''}`
    : item.kind === 'skill' ? `/${item.value} `
    : item.kind === 'bot' || item.kind === 'worker' ? `@${item.value} ` : `${item.value} `;
  return { draft: draft.slice(0, trigger.start) + inserted + draft.slice(trigger.end), cursor: trigger.start + inserted.length };
}

export function inlineHighlightSegments(draft: string, catalog: CommandsResponse): HighlightSegment[] {
  const segments: HighlightSegment[] = [];
  let pos = 0;
  for (const { entity } of parseCommandInput(draft, catalog).directives) {
    if (entity.type === 'command') continue;
    if (entity.offset > pos) segments.push({ text: draft.slice(pos, entity.offset) });
    segments.push({ text: draft.slice(entity.offset, entity.offset + entity.length), kind: entity.type });
    pos = entity.offset + entity.length;
  }
  if (pos < draft.length) segments.push({ text: draft.slice(pos) });
  return segments;
}

export function atomicBackspace(draft: string, cursor: number, catalog: CommandsResponse): { draft: string; cursor: number } | null {
  for (const { entity } of parseCommandInput(draft, catalog).directives) {
    if (entity.type === 'command') continue;
    const end = entity.offset + entity.length;
    if (cursor === end || (cursor === end + 1 && draft[end] === ' ')) {
      const after = draft[end] === ' ' ? end + 1 : end;
      return { draft: draft.slice(0, entity.offset) + draft.slice(after), cursor: entity.offset };
    }
  }
  return null;
}

export function composeSubmission(draft: string, catalog: CommandsResponse): { text: string; entities: MessageEntity[] } {
  const shift = draft.length - draft.trimStart().length;
  return { text: draft.trim(), entities: parseCommandInput(draft, catalog).directives.map(({ entity }) => ({ ...entity, offset: entity.offset - shift })) };
}

/** 服务端驱动的输入补全状态：拉取 /api/commands、维护光标/触发态/高亮项与 WAI-ARIA 滚动同步。
 *  只用 useState / useRef / useCallback / useEffect：兼容看板无 DOM 单测的 react mock。 */
export function useComposerCommands({ read, conv, stamp, draft, cursor, disabled }: {
  read: BoardRead; conv: string; stamp: string; draft: string; cursor: number; disabled: boolean;
}) {
  const listboxId = 'composer-command-listbox';
  const [catalog, setCatalog] = useState<CommandsResponse>(EMPTY_CATALOG);
  const [activeIndex, setActiveIndex] = useState(0);
  const [dismissedAt, setDismissedAt] = useState<string | null>(null);
  const warmed = useRef(new Set<string>());

  const fetchCatalog = useCallback((warm?: string) => {
    const q = new URLSearchParams();
    if (conv !== MAIN_CONV) q.set('conv', conv);
    if (warm) q.set('warm', warm);
    const url = q.toString() ? `/api/commands?${q.toString()}` : '/api/commands';
    void read(url).then(async (res) => {
      if (!res.ok) return;
      setCatalog(await res.json() as CommandsResponse);
    }).catch(() => undefined);
  }, [read, conv]);

  // 换了对话马上拉；别的数变了（元说完一轮、多了个 bot）等框里有字再拉，先照手上这份。
  const asked = useRef<{ conv: string; stamp: string } | null>(null);
  const typing = draft !== '';
  useEffect(() => {
    const last = asked.current;
    if (last?.conv === conv && (last.stamp === stamp || !typing)) return;
    asked.current = { conv, stamp };
    fetchCatalog();
  }, [fetchCatalog, stamp, conv, typing]);

  const trigger = disabled ? null : detectTrigger(draft, cursor, catalog);
  const triggerKey = trigger ? `${trigger.kind}:${trigger.start}:${trigger.query}` : null;
  const open = trigger !== null && dismissedAt !== triggerKey;

  // 若进入某 worker 的模型槽位时还没缓存到模型，后台触发一次非阻塞预热。
  useEffect(() => {
    if (trigger?.kind !== 'model') return;
    const p = findParticipant(catalog, trigger.target);
    if (p && p.models.length === 0 && !warmed.current.has(p.id)) {
      warmed.current.add(p.id);
      fetchCatalog(p.id);
    }
  }, [trigger, catalog, fetchCatalog]);

  const items = open ? buildSuggestions(trigger, catalog) : [];
  const groups = groupSuggestions(items);
  const clamped = items.length > 0 ? Math.min(activeIndex, items.length - 1) : 0;
  const active = items[clamped];
  const activeId = active ? `${listboxId}-${active.id}` : undefined;

  // 光标或查询变化时重置高亮到第一项。
  useEffect(() => { setActiveIndex(0); }, [triggerKey]);

  // WAI-ARIA APG：aria-activedescendant 变化时手动把高亮项滚入视口。
  useEffect(() => {
    if (!open || !activeId) return;
    document.getElementById(activeId)?.scrollIntoView?.({ block: 'nearest' });
  }, [open, activeId]);

  const ghost = open ? computeGhost(draft, cursor, trigger, active) : null;

  return {
    catalog,
    segments: inlineHighlightSegments(draft, catalog),
    trigger,
    items,
    groups,
    open: open && items.length > 0,
    activeIndex: clamped,
    active,
    activeId,
    listboxId,
    ghost,
    move: (delta: number) => setActiveIndex((i) => items.length ? (i + delta + items.length) % items.length : 0),
    hover: (index: number) => setActiveIndex(index),
    dismiss: () => setDismissedAt(triggerKey),
    resetDismiss: () => setDismissedAt(null),
  };
}
