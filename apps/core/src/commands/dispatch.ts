// 统一命令与路由分发器：Web（POST /api/messages）与外部渠道（gateway.ts）共用。
// 1. In-chat Commands：在 acceptInput 之前短路执行，走 answerByCode 同步回执，不调元的大模型。
// 2. User-Controlled Prompts（/skill）：校验后带结构化 entities 进 acceptInput，由 Yuan 确定性注入 SKILL.md。
// 3. Chat Participants（@bot / @worker [model] [effort]）：先做确定性参数校验（未命中显式报错、不静默回退），
//    再带结构化 entities 进 acceptInput，由元结合上下文、截图和仓库路径补全任务说明并钉死目标派发。
import {
  fuzzyScore,
  parseCommandInput,
  REPORT_MODES,
  type CommandsResponse,
  type CoreEvent,
  type MessageAbout,
  type MessageEntity,
  type ReportMode,
  type Via,
} from '@yuan/shared';
import type { Config } from '../config.ts';
import type { BrainDesk } from '../http/brain.ts';
import { acceptInput, answerByCode } from '../agent/input.ts';
import { listSkills } from '../agent/skills.ts';
import { tasksRunning } from '../agent/status.ts';
import { changeBrain } from '../agent/tools/brain-setting.ts';
import type { McpToolInfo } from '../agent/mcp.ts';
import type { Yuan } from '../agent/yuan.ts';
import { botOfConv, liveBots } from '../bots/store.ts';
import type { Ledger } from '../ledger/db.ts';
import type { MemoryWriter } from '../memory/writer.ts';
import { undoLatest } from '../settings/changes.ts';
import { change } from '../settings/http.ts';
import { getSetting, setSetting, type Live } from '../settings/store.ts';
import { checkModelEffort, type Catalogs } from '../workers/models.ts';
import type { WorkersRegistry } from '../workers/registry.ts';
import { cliModel, subagentModel } from '../workers/status.ts';
import { buildCommandCatalog } from './registry.ts';

export type CommandDispatchDeps = {
  dataDir: string;
  config: Config;
  ledger: Ledger;
  writer: MemoryWriter;
  yuan: Yuan;
  emit: (e: CoreEvent) => void;
  workers: () => WorkersRegistry | undefined;
  catalogs: Catalogs;
  live?: Live;
  brain?: () => BrainDesk | undefined;
  taskUpdated?: (id: string) => void;
  wakeEffects?: () => void;
  stopConv?: (conv: string) => Promise<'stopped' | 'idle'>;
  externalTools?: () => McpToolInfo[];
  repoAliases?: Record<string, string>;
};

export type DispatchMessageInput = {
  via: Via;
  text: string;
  threadId?: string;
  platformMsgId?: string;
  files?: string[];
  folders?: string[];
  conv?: string;
  replyTo?: string;
  about?: MessageAbout;
  entities?: MessageEntity[];
};

export type DispatchOutcome =
  | { ok: true; kind: 'command' | 'mention' | 'chat'; event_id: string }
  | { ok: false; error: string };

const ON_WORDS = new Set(['on', 'true', '1', '开', '开启', '打开']);
const OFF_WORDS = new Set(['off', 'false', '0', '关', '关闭']);

function parseBoolArg(raw: string): boolean | null | 'invalid' {
  const s = raw.trim().toLowerCase();
  if (s === '') return null;
  if (ON_WORDS.has(s)) return true;
  if (OFF_WORDS.has(s)) return false;
  return 'invalid';
}

function stripEntitiesFromText(text: string, entities: MessageEntity[]): string {
  const spans = entities
    .filter((e) => e.length > 0 && e.offset >= 0 && e.offset + e.length <= text.length)
    .sort((a, b) => a.offset - b.offset);
  if (!spans.length) return text.trim();
  let out = '';
  let cursor = 0;
  for (const s of spans) {
    if (s.offset > cursor) out += text.slice(cursor, s.offset);
    cursor = Math.max(cursor, s.offset + s.length);
  }
  if (cursor < text.length) out += text.slice(cursor);
  return out.trim();
}

function closestSuggestion(query: string, candidates: string[]): string | undefined {
  let best: { id: string; score: number } | undefined;
  for (const id of candidates) {
    const score = fuzzyScore(query, id);
    if (score !== null && (!best || score > best.score)) best = { id, score };
  }
  return best?.id;
}

export function commandCatalog(deps: CommandDispatchDeps, conv?: string): CommandsResponse {
  return buildCommandCatalog({
    dataDir: deps.dataDir,
    ledger: deps.ledger,
    workers: deps.workers,
    workerContext: () => deps.yuan.workerContext(),
    catalogs: deps.catalogs,
    chain: deps.yuan.chain,
    brainOptions: () => deps.yuan.chain.chain().map((id) => ({ value: id })),
    ...(conv !== undefined && { conv }),
  });
}

export async function dispatchMessage(deps: CommandDispatchDeps, input: DispatchMessageInput): Promise<DispatchOutcome> {
  const catalog = commandCatalog(deps, input.conv);
  let entities: MessageEntity[];
  let body: string;

  if (input.entities?.length) {
    entities = input.entities;
    body = stripEntitiesFromText(input.text, entities);
  } else {
    const parsed = parseCommandInput(input.text, catalog);
    if (parsed.error) return { ok: false, error: parsed.error };
    entities = parsed.directives.map((d) => d.entity);
    body = parsed.body;
  }

  // 1) In-chat Command：独占本条消息，同步短路执行。
  const cmdEntity = entities.find((e): e is Extract<MessageEntity, { type: 'command' }> => e.type === 'command');
  if (cmdEntity) {
    const known = catalog.commands.find((c) => c.kind === 'action' && c.name.toLowerCase() === cmdEntity.name.toLowerCase());
    if (!known) return { ok: false, error: `没有这个命令：/${cmdEntity.name}` };
    const args = cmdEntity.args ?? body;
    const reply = await executeAction(deps, { name: known.name, args, via: input.via, ...(input.conv !== undefined && { conv: input.conv }), catalog });
    if (!reply.ok) return reply;
    const res = answerByCode({ writer: deps.writer, ledger: deps.ledger, emit: deps.emit }, {
      via: input.via,
      text: input.text,
      ...(input.threadId !== undefined && { threadId: input.threadId }),
      ...(input.conv !== undefined && { conv: input.conv }),
      ...(input.platformMsgId !== undefined && { platformMsgId: input.platformMsgId }),
      ...(input.files?.length && { files: input.files }),
      entities,
      reply: reply.text,
    });
    return { ok: true, kind: 'command', event_id: res.user.event_id };
  }

  // 2) 校验所有显式 /skill 实体。
  const botScope = input.conv !== undefined ? botOfConv(deps.ledger.db, input.conv) : undefined;
  const availableSkills = listSkills(deps.dataDir).filter((s) => !botScope || botScope.skills.includes(s.name));
  const skillEntities = entities.filter((e): e is Extract<MessageEntity, { type: 'skill' }> => e.type === 'skill');
  for (const se of skillEntities) {
    if (!availableSkills.some((s) => s.name === se.name)) {
      return { ok: false, error: `没有这个技能：/${se.name}。现有：${availableSkills.map((s) => s.name).join('、') || '无'}` };
    }
  }

  // 3) 显式 @target（Chat Participant）：先做确定性目标与型号/档位校验，再交给元结合上下文补全任务说明并钉死派发。
  const mentions = entities.filter((e): e is Extract<MessageEntity, { type: 'mention' }> => e.type === 'mention');
  for (const mention of mentions) {
    const validated = validateParticipant(deps, mention, body);
    if (!validated.ok) return validated;
    // 归一化 target 名称，确保 Yuan 与工具层拿到的都是准确 id/name。
    entities = entities.map((e) => e === mention ? { ...e, target: validated.target } : e);
  }

  // 4) 普通消息、/skill、或已校验的 @bot/@worker：统一进入 acceptInput，由 Yuan 结合完整上下文处理并强制执行实体约束。
  const user = acceptInput({ writer: deps.writer, ledger: deps.ledger, yuan: deps.yuan }, {
    source: 'chat',
    via: input.via,
    text: input.text,
    ...(input.threadId !== undefined && { threadId: input.threadId }),
    ...(input.platformMsgId !== undefined && { platformMsgId: input.platformMsgId }),
    ...(input.files?.length && { files: input.files }),
    ...(input.folders?.length && { folders: input.folders }),
    ...(input.conv !== undefined && { conv: input.conv }),
    ...(input.replyTo !== undefined && { replyTo: input.replyTo }),
    ...(input.about !== undefined && { about: input.about }),
    ...(entities.length > 0 && { entities }),
  });
  return { ok: true, kind: mentions.length ? 'mention' : 'chat', event_id: user.event_id };
}

function validateParticipant(
  deps: CommandDispatchDeps,
  mention: Extract<MessageEntity, { type: 'mention' }>,
  body: string,
): { ok: true; target: string } | { ok: false; error: string } {
  if (mention.target_kind === 'bot') {
    const bot = liveBots(deps.ledger.db).find((b) => b.name.toLowerCase() === mention.target.toLowerCase());
    if (!bot) return { ok: false, error: `没有叫 ${mention.target} 的专岗` };
    if (!body.trim()) return { ok: false, error: `请在 @${bot.name} 后写明要它做什么` };
    return { ok: true, target: bot.name };
  }

  // Worker 显式指派：强制走 checkModelEffort 校验，未命中合法值直接报错、不静默回退。
  const workers = deps.workers();
  const workerName = workers ? Object.keys(workers.workers).find((k) => k.toLowerCase() === mention.target.toLowerCase()) : undefined;
  const workerDef = workerName && workers ? workers.workers[workerName] : undefined;
  if (!workers || !workerName || !workerDef) return { ok: false, error: `没有这个工人：${mention.target}` };
  if (!body.trim()) return { ok: false, error: `请在 @${workerName} 后写明要派的任务内容` };

  const workerCatalog = deps.catalogs.peek(workerName);
  const ctx = deps.yuan.workerContext();
  const subagent = workerDef.adapter === 'yuan-agent' ? subagentModel(ctx, workerDef) : undefined;
  const current = workerDef.adapter === 'yuan-agent' ? subagent?.id ?? null : cliModel(deps.ledger, workerDef);
  if (mention.model !== undefined || mention.effort !== undefined) {
    const checked = checkModelEffort(workerCatalog, current, mention.model, mention.effort);
    if (!checked.ok) {
      let hint = '';
      if (checked.code === 'model_unknown' && mention.model) {
        const guess = closestSuggestion(mention.model, workerCatalog.map((m) => m.id));
        if (guess) hint = `（你是不是要选 ${guess}？）`;
      } else if (checked.code === 'effort_unknown' && mention.effort) {
        const m = workerCatalog.find((x) => x.id === (mention.model ?? current));
        const pool = m ? m.efforts : [...new Set(workerCatalog.flatMap((x) => x.efforts))];
        const guess = closestSuggestion(mention.effort, pool);
        if (guess) hint = `（你是不是要选 ${guess}？）`;
      }
      return { ok: false, error: `${checked.text}${hint}` };
    }
  }
  return { ok: true, target: workerName };
}

async function executeAction(
  deps: CommandDispatchDeps,
  o: { name: string; args: string; via: Via; conv?: string; catalog: CommandsResponse },
): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  const { ledger, config, live, emit } = deps;
  const apply = (key: 'pulse' | 'mac.keep_awake' | 'report.mode', value: boolean | ReportMode, before: boolean | ReportMode) => {
    if (live) {
      change({ ledger, live, emit }, key as never, value as never, 'owner', { before: before as never });
    } else {
      setSetting(ledger, key as never, value as never);
      emit({ type: 'settings.changed', data: { key } });
    }
  };

  if (o.name === 'stop') {
    if (o.conv !== undefined && deps.stopConv) {
      const r = await deps.stopConv(o.conv);
      return { ok: true, text: r === 'stopped' ? '已请求停止当前这一轮。' : '现在没有在跑的对话。' };
    }
    const running = deps.yuan.agentStatus(o.conv).turn_id !== null;
    if (running) {
      void deps.yuan.stop(o.via, o.conv);
      return { ok: true, text: '已请求停止当前这一轮。' };
    }
    const n = tasksRunning(ledger);
    return { ok: true, text: n ? `现在没有在跑的对话，后台还有 ${n} 个任务在跑。` : '现在没有在跑的对话。' };
  }

  if (o.name === 'pulse') {
    const cur = getSetting(ledger, 'pulse') ?? true;
    const parsed = parseBoolArg(o.args);
    if (parsed === 'invalid') return { ok: false, error: '用法：/pulse on | off（不带参数直接切换）' };
    const next = parsed === null ? !cur : parsed;
    apply('pulse', next, cur);
    return { ok: true, text: `已${next ? '开启' : '关闭'}主动模式。` };
  }

  if (o.name === 'awake') {
    const cur = getSetting(ledger, 'mac.keep_awake') ?? false;
    const parsed = parseBoolArg(o.args);
    if (parsed === 'invalid') return { ok: false, error: '用法：/awake on | off（不带参数直接切换）' };
    const next = parsed === null ? !cur : parsed;
    apply('mac.keep_awake', next, cur);
    return { ok: true, text: `已${next ? '开启' : '关闭'}干活防休眠。` };
  }

  if (o.name === 'report') {
    const cur = getSetting(ledger, 'report.mode') ?? config.report.default_mode;
    const mode = o.args.trim();
    if (!mode) return { ok: true, text: `当前汇报方式：${cur}（可选：${REPORT_MODES.join(' / ')}）。` };
    if (!(REPORT_MODES as readonly string[]).includes(mode)) return { ok: false, error: `汇报方式只能选：${REPORT_MODES.join(' / ')}` };
    apply('report.mode', mode as ReportMode, cur);
    return { ok: true, text: `汇报方式已改为 ${mode}。` };
  }

  if (o.name === 'brain') {
    const desk = deps.brain?.();
    if (!desk) return { ok: false, error: '当前环境不支持通过命令切换大脑' };
    const parts = o.args.trim() ? o.args.trim().split(/\s+/) : [];
    const want = parts.length === 0 ? {} : {
      brain: parts[0],
      ...(parts[1] !== undefined && { model: parts[1].toLowerCase() === 'default' ? null : parts[1] }),
      ...(parts[2] !== undefined && { effort: parts[2] }),
    };
    return { ok: true, text: await changeBrain(desk, want) };
  }

  if (o.name === 'undo') {
    if (!live) return { ok: false, error: '当前环境不支持撤销设置' };
    const undone = undoLatest({ ledger, live, emit });
    return { ok: true, text: undone ? `已撤回：${undone}` : '没有可撤回的设置改动。' };
  }

  if (o.name === 'status') {
    const head = deps.yuan.chain.chain()[0] ?? '未配置';
    const pulse = getSetting(ledger, 'pulse') ?? true;
    const awake = getSetting(ledger, 'mac.keep_awake') ?? false;
    const report = getSetting(ledger, 'report.mode') ?? config.report.default_mode;
    const running = tasksRunning(ledger);
    const bots = o.catalog.participants.filter((p) => p.kind === 'bot').length;
    const workers = o.catalog.participants.filter((p) => p.kind === 'worker').length;
    return {
      ok: true,
      text: `大脑：${head} · 在跑任务：${running} · 主动：${pulse ? '开' : '关'} · 防休眠：${awake ? '开' : '关'} · 汇报：${report} · 专岗 ${bots} / 工人 ${workers}`,
    };
  }

  if (o.name === 'help') {
    const actions = o.catalog.commands.filter((c) => c.kind === 'action').map((c) => `/${c.name}（${c.label}）`).join('、');
    const skills = o.catalog.commands.filter((c) => c.kind === 'skill').map((c) => `/${c.name}`).join('、') || '无';
    const parts = o.catalog.participants.map((p) => {
      const label = p.models.find(m => m.id === p.id && m.id === p.default_model)?.label ?? p.label;
      return label === p.id ? `@${p.id}` : `@${p.id}（${label}）`;
    }).join('、') || '无';
    return { ok: true, text: `快捷命令：${actions}\n技能：${skills}\n指派对象：${parts}\n用法示例：/pulse off、/skill 说明、@worker [型号] [档位] 任务内容` };
  }

  return { ok: false, error: `没有这个命令：/${o.name}` };
}
