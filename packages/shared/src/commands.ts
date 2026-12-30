// Chat Command Grammar & Structured Message Entities：前后端共用一套触发词、模糊匹配与实体形状。

export type CommandKind = 'action' | 'skill' | 'acp';
export type CommandOption = { value: string; label?: string };
export type CommandItem = {
  name: string;
  label: string;
  description: string;
  kind: CommandKind;
  /** 可选参数提示（与 ACP availableCommands.input.hint 对齐）。 */
  hint?: string;
  /** 固定可选参数值，用于 Contextual Argument Autocomplete。 */
  options?: CommandOption[];
  /** 来源标识（如 ACP agent id）。 */
  source?: string;
};

export type ParticipantModel = { id: string; label: string; efforts: string[] };
export type ParticipantKind = 'bot' | 'worker';
export type ParticipantItem = {
  id: string;
  label: string;
  kind: ParticipantKind;
  description: string;
  default_model?: string | null;
  models: ParticipantModel[];
};

export type CommandsResponse = {
  commands: CommandItem[];
  participants: ParticipantItem[];
};

/** 附着在消息上的结构化实体：offset / length 按 UTF-16 码元计（与 JS string / Telegram MessageEntity 一致）。 */
export type MessageEntity =
  | { type: 'command'; offset: number; length: number; name: string; args?: string }
  | { type: 'skill'; offset: number; length: number; name: string }
  | { type: 'mention'; offset: number; length: number; target: string; target_kind: ParticipantKind; model?: string; effort?: string };

export type TriggerContext =
  | { kind: 'command'; start: number; end: number; query: string; inline?: boolean }
  | { kind: 'command_arg'; start: number; end: number; command: string; query: string }
  | { kind: 'participant'; start: number; end: number; query: string }
  | { kind: 'model'; start: number; end: number; target: string; query: string }
  | { kind: 'effort'; start: number; end: number; target: string; model: string; query: string };

export type ParsedDirective =
  | { kind: 'action'; name: string; args: string; entity: Extract<MessageEntity, { type: 'command' }> }
  | { kind: 'skill'; name: string; entity: Extract<MessageEntity, { type: 'skill' }> }
  | { kind: 'mention'; target: string; targetKind: ParticipantKind; model?: string; effort?: string; entity: Extract<MessageEntity, { type: 'mention' }> };

export type ParseResult = {
  /** 识别出的命令 / 技能 / 显式指派实体。 */
  directives: ParsedDirective[];
  /** 去掉前导指令头之后的正文。 */
  body: string;
  /** 校验前词法层面已识别出的错误（如未知槽位值）。 */
  error?: string;
};

const SEP = /[\s/_.:-]/;
const EFFORT_WORDS = new Set(['off', 'none', 'minimal', 'low', 'medium', 'med', 'high', 'max', 'xhigh', 'ultra', 'fast']);
const ASCII_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/;

/**
 * 模糊子序列匹配（参考 fzf 词边界加权）+ 1 位相邻字母换位容错（如 neno → neon）。
 * 返回分值（越大越靠前），不匹配返回 null。
 */
export function fuzzyScore(rawQuery: string, rawTarget: string, aliases: string[] = []): number | null {
  const query = rawQuery.trim().toLowerCase();
  if (query === '') return 1;
  let best = scoreOne(query, rawTarget);
  for (const a of aliases) {
    const s = scoreOne(query, a);
    if (s !== null && (best === null || s > best)) best = s;
  }
  return best;
}

function scoreOne(query: string, rawTarget: string): number | null {
  const target = rawTarget.toLowerCase();
  if (target === query) return 1000;
  if (target.startsWith(query)) return 750 - (target.length - query.length) * 0.5;
  const sub = subsequenceScore(query, rawTarget, target);
  if (sub !== null) return sub;
  // 相邻字母换位容错：对常见拼写手误（neno → neon、calude → claude）给较低但命中的分数。
  if (query.length >= 3) {
    for (let i = 0; i < query.length - 1; i++) {
      if (query[i] === query[i + 1]) continue;
      const swapped = query.slice(0, i) + query[i + 1] + query[i] + query.slice(i + 2);
      if (target === swapped) return 520;
      if (target.startsWith(swapped)) return 460 - (target.length - swapped.length) * 0.5;
      const s = subsequenceScore(swapped, rawTarget, target);
      if (s !== null) return Math.max(1, s - 120);
    }
  }
  return null;
}

function subsequenceScore(query: string, rawTarget: string, lowerTarget: string): number | null {
  let qi = 0;
  let score = 0;
  let prev = -2;
  let first = -1;
  for (let ti = 0; ti < lowerTarget.length && qi < query.length; ti++) {
    if (lowerTarget[ti] !== query[qi]) continue;
    if (first === -1) first = ti;
    score += 10;
    if (ti === prev + 1) score += 16;
    const ch = rawTarget[ti] ?? '';
    const before = ti > 0 ? rawTarget[ti - 1] ?? '' : '';
    const isUpper = ch >= 'A' && ch <= 'Z';
    const prevLower = before >= 'a' && before <= 'z';
    if (ti === 0) score += 32;
    else if (SEP.test(before)) score += 28;
    else if (isUpper && prevLower) score += 24;
    if (prev >= 0 && ti > prev + 1) score -= Math.min(12, ti - prev - 1);
    prev = ti;
    qi++;
  }
  if (qi < query.length) return null;
  return score - first * 0.5 - (lowerTarget.length - query.length) * 0.25;
}

/** 按模糊分数给候选项排序，空查询保留原顺序。 */
export function rankMatches<T>(items: readonly T[], query: string, keys: (item: T) => { primary: string; aliases?: string[] }): T[] {
  const q = query.trim();
  if (q === '') return [...items];
  const scored: { item: T; score: number; index: number }[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item === undefined) continue;
    const k = keys(item);
    const s = fuzzyScore(q, k.primary, k.aliases);
    if (s !== null) scored.push({ item, score: s, index: i });
  }
  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.map((x) => x.item);
}

/** 查找某个 target（不区分大小写，匹配 id 或 label）。 */
export function findParticipant(catalog: CommandsResponse, token: string): ParticipantItem | undefined {
  const low = token.toLowerCase();
  return catalog.participants.find((p) => p.id.toLowerCase() === low || p.label.toLowerCase() === low);
}

/** 在 worker 的模型目录里找精确匹配（按 id 或 label，不区分大小写）。 */
export function findModel(participant: ParticipantItem, token: string): ParticipantModel | undefined {
  const low = token.toLowerCase();
  return participant.models.find((m) => m.id.toLowerCase() === low || m.label.toLowerCase() === low);
}

/**
 * 光标处的 Trigger Character 与上下文槽位检测：
 * - `/` 命令只认整段话的开头，和 parseCommandInput 一致；别处的 `/` 只补技能。token 内出现第二个 `/`（如 `/Users/a`）立刻退出，不误伤路径；
 * - `@` 只在行首或空白后触发，不误伤邮箱 `a@b.com`；
 * - 依次识别 `/cmd` → `/cmd <arg>`、`@target` → `@target <model>` → `@target <model> <effort>`。
 */
export function detectTrigger(text: string, cursor: number, catalog: CommandsResponse): TriggerContext | null {
  const before = text.slice(0, cursor);
  if (inCode(before)) return null;
  // 只看当前行：跨行正文不再触发头部补全。
  const lineStart = before.lastIndexOf('\n') + 1;
  const line = before.slice(lineStart);

  // 1) 开头的 `/` 触发（允许前导空格和空行）。
  const slashMatch = text.slice(0, lineStart).trim() === '' ? /^(\s*)\/(.*)$/.exec(line) : null;
  if (slashMatch) {
    const lead = (slashMatch[1] ?? '').length;
    const rest = slashMatch[2] ?? '';
    const space = rest.search(/\s/);
    if (space === -1) {
      // 含第二个 `/` 视为文件路径（如 `/Users/foo`），不触发命令。
      if (rest.includes('/')) return null;
      return { kind: 'command', start: lineStart + lead, end: cursor, query: rest };
    }
    const cmdName = rest.slice(0, space);
    if (cmdName.includes('/')) return null;
    const cmd = catalog.commands.find((c) => c.name.toLowerCase() === cmdName.toLowerCase());
    if (cmd?.options?.length) {
      const afterCmd = rest.slice(space);
      const argMatch = /^(\s+)(\S*)$/.exec(afterCmd);
      if (argMatch) {
        const argStart = lineStart + lead + 1 + space + (argMatch[1] ?? '').length;
        return { kind: 'command_arg', start: argStart, end: cursor, command: cmd.name, query: argMatch[2] ?? '' };
      }
    }
  }

  // 动作命令后面整段都是它的参数，补出来的技能和指派不会生效。
  if (leadingAction(text, catalog)) return null;
  const inlineSlash = /(?:^|[^A-Za-z0-9._:/-])\/([^\s/]*)$/.exec(line);
  const slashStart = inlineSlash ? line.length - (inlineSlash[1] ?? '').length - 1 : -1;

  // 2) 行内最后一个位于行首或空白后的 `@`（支持 `/skill @worker model effort` 组合）。
  let at = -1;
  for (let i = line.length - 1; i >= 0; i--) {
    const prev = i > 0 ? line[i - 1] ?? '' : '';
    if (line[i] === '@' && (i === 0 || !/[A-Za-z0-9._%+-]/.test(prev))) {
      at = i;
      break;
    }
  }
  if (slashStart > at) return { kind: 'command', start: lineStart + slashStart, end: cursor, query: inlineSlash?.[1] ?? '', inline: true };
  if (at === -1) return null;
  const segment = line.slice(at + 1);
  // 按空白切出最多 4 段（target, model, effort, extra）。
  const tokens: { text: string; start: number; end: number }[] = [];
  const re = /\S+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(segment)) !== null) {
    tokens.push({ text: m[0], start: lineStart + at + 1 + m.index, end: lineStart + at + 1 + m.index + m[0].length });
    if (tokens.length > 3) return null;
  }
  const trailingSpace = /\s$/.test(segment);

  // 槽位 0：`@` 或 `@query`
  const tok0 = tokens[0];
  if (!tok0 || (tokens.length === 1 && !trailingSpace)) {
    return { kind: 'participant', start: lineStart + at, end: cursor, query: tok0?.text ?? '' };
  }

  const target = findParticipant(catalog, tok0.text);
  if (!target || target.kind !== 'worker' || target.models.length === 0) return null;

  // 槽位 1：`@worker ` 或 `@worker <modelQuery>`
  const tok1 = tokens[1];
  if (!tok1 && trailingSpace) {
    return { kind: 'model', start: cursor, end: cursor, target: target.id, query: '' };
  }
  if (tok1 && tokens.length === 2 && !trailingSpace) {
    const q = tok1.text;
    // 用户直接开始打中文或与任何模型都无关的词，收起补全不打扰。
    if (!target.models.some((model) => fuzzyScore(q, model.id, [model.label]) !== null)) return null;
    return { kind: 'model', start: tok1.start, end: cursor, target: target.id, query: q };
  }

  // 槽位 2：`@worker <model> ` 或 `@worker <model> <effortQuery>`
  if (!tok1) return null;
  const model = findModel(target, tok1.text);
  if (!model || model.efforts.length === 0) return null;
  const tok2 = tokens[2];
  if (!tok2 && trailingSpace) {
    return { kind: 'effort', start: cursor, end: cursor, target: target.id, model: model.id, query: '' };
  }
  if (tok2 && tokens.length === 3 && !trailingSpace) {
    const q = tok2.text;
    if (!model.efforts.some((e) => fuzzyScore(q, e) !== null)) return null;
    return { kind: 'effort', start: tok2.start, end: cursor, target: target.id, model: model.id, query: q };
  }
  return null;
}

/**
 * 纯文本词法解析（Web 未带实体或外部渠道纯文本手打共用）：
 * - 支持行首 `/action [args]`（短路控制面指令）
 * - 支持前导 `/skill` 与 `@target [model] [effort]`（可单独或组合使用）
 * - 对路径 `/Users/...`、邮箱 `a@b.com` 和自然语言保持原样不误判
 * - 显式写了模型或档位词时原样保留给 core 用 checkModelEffort 校验，不静默回退
 */
function inCode(text: string): boolean {
  let fence = false;
  let inline = false;
  for (let i = 0; i < text.length; i++) {
    if (text.startsWith('```', i)) { fence = !fence; inline = false; i += 2; }
    else if (!fence && text[i] === '`') inline = !inline;
    else if (text[i] === '\n' && !fence) inline = false;
  }
  return fence || inline;
}

function leadingAction(text: string, catalog: CommandsResponse): { name: string; offset: number } | null {
  const head = /^(\s*)\/([^\s/]+)(?!\S)/.exec(text);
  const cmd = head && catalog.commands.find((c) => c.kind === 'action' && c.name.toLowerCase() === head[2]?.toLowerCase());
  return cmd ? { name: cmd.name, offset: (head[1] ?? '').length } : null;
}

export function parseCommandInput(text: string, catalog: CommandsResponse): ParseResult {
  const directives: ParsedDirective[] = [];
  const action = leadingAction(text, catalog);
  if (action) {
    const { name, offset } = action;
    const length = 1 + name.length;
    const args = text.slice(offset + length).trim();
    const entity: Extract<MessageEntity, { type: 'command' }> = { type: 'command', offset, length, name, ...(args && { args }) };
    return { directives: [{ kind: 'action', name, args, entity }], body: '' };
  }
  const seen = new Set<string>();
  const participants = catalog.participants.flatMap((p) => [p.id, p.label].map((name) => ({ p, name })))
    .filter(({ name }) => { const key = name.toLowerCase(); if (!name.trim() || seen.has(key)) return false; seen.add(key); return true; })
    .sort((a, b) => b.name.length - a.name.length);
  const skills = catalog.commands.filter((c) => c.kind === 'skill' && c.name.trim() !== '').sort((a, b) => b.name.length - a.name.length);
  const boundary = (name: string, next: string) => !/[A-Za-z0-9]$/.test(name) || !/[A-Za-z0-9_-]/.test(next);
  const token = (from: number) => {
    const m = /^[ \t]+([^\s]+)/.exec(text.slice(from));
    return m ? { value: m[1] ?? '', end: from + m[0].length } : null;
  };
  let fence = false;
  let inline = false;
  for (let i = 0; i < text.length; i++) {
    if (text.startsWith('```', i)) { fence = !fence; inline = false; i += 2; continue; }
    if (!fence && text[i] === '`') { inline = !inline; continue; }
    if (text[i] === '\n' && !fence) inline = false;
    if (fence || inline) continue;
    const prev = text[i - 1] ?? '';
    if (text[i] === '@' && !/[A-Za-z0-9._%+-]/.test(prev)) {
      const found = participants.find(({ name }) => text.slice(i + 1, i + 1 + name.length).toLowerCase() === name.toLowerCase() && boundary(name, text[i + 1 + name.length] ?? ''));
      if (!found) continue;
      const participant = found.p;
      let end = i + 1 + found.name.length;
      let model: string | undefined;
      let effort: string | undefined;
      if (participant.kind === 'worker') {
        const t1 = token(end);
        const t2 = t1 ? token(t1.end) : null;
        if (t1 && !/^[/@]/.test(t1.value)) {
          const matched = findModel(participant, t1.value);
          if (matched || (t2 && isEffortToken(t2.value, participant)) || (ASCII_TOKEN.test(t1.value) && (participant.models.some((m) => fuzzyScore(t1.value, m.id, [m.label]) !== null) || (/[-.:]/.test(t1.value) && /\d/.test(t1.value))))) {
            model = matched?.id ?? t1.value; end = t1.end;
            if (t2 && isEffortToken(t2.value, participant, matched)) { effort = matched?.efforts.find((e) => e.toLowerCase() === t2.value.toLowerCase()) ?? t2.value; end = t2.end; }
          }
        }
      }
      const entity: Extract<MessageEntity, { type: 'mention' }> = { type: 'mention', offset: i, length: end - i, target: participant.id, target_kind: participant.kind, ...(model !== undefined && { model }), ...(effort !== undefined && { effort }) };
      directives.push({ kind: 'mention', target: participant.id, targetKind: participant.kind, ...(model !== undefined && { model }), ...(effort !== undefined && { effort }), entity });
      i = end - 1;
    } else if (text[i] === '/' && !/[A-Za-z0-9._:/-]/.test(prev)) {
      const skill = skills.find((c) => text.slice(i + 1, i + 1 + c.name.length).toLowerCase() === c.name.toLowerCase() && boundary(c.name, text[i + 1 + c.name.length] ?? '') && text[i + 1 + c.name.length] !== '/');
      if (!skill) continue;
      const entity: Extract<MessageEntity, { type: 'skill' }> = { type: 'skill', offset: i, length: skill.name.length + 1, name: skill.name };
      directives.push({ kind: 'skill', name: skill.name, entity });
      i += skill.name.length;
    }
  }
  let body = '';
  let cursor = 0;
  for (const { entity } of directives) { body += text.slice(cursor, entity.offset); cursor = entity.offset + entity.length; }
  return { directives, body: (body + text.slice(cursor)).trim() };
}

function isEffortToken(token: string, participant: ParticipantItem, model?: ParticipantModel): boolean {
  if (!ASCII_TOKEN.test(token)) return false;
  const low = token.toLowerCase();
  if (EFFORT_WORDS.has(low)) return true;
  const pool = model ? model.efforts : [...new Set(participant.models.flatMap((m) => m.efforts))];
  return pool.some((e) => e.toLowerCase() === low || (low.length >= 3 && fuzzyScore(low, e) !== null));
}
