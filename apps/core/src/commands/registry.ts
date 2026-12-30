// 动态命令与参与者目录：合并控制面快捷指令、技能（SKILL.md）、ACP 声明命令，以及在岗 bot 与已配置 worker。
import type { CommandItem, CommandsResponse, ParticipantItem } from '@yuan/shared';
import { REPORT_MODES } from '@yuan/shared';
import { agentOf } from '../agent/brain/catalog.ts';
import type { BrainChain } from '../agent/brain/chain.ts';
import type { BrainProvider } from '../agent/brain/types.ts';
import { listSkills } from '../agent/skills.ts';
import { botOfConv, liveBots } from '../bots/store.ts';
import { agentRoot, getConv } from '../conversations/store.ts';
import type { Ledger } from '../ledger/db.ts';
import { cliModel, familyOf, subagentModel, type WorkerContext } from '../workers/status.ts';
import type { Catalogs } from '../workers/models.ts';
import type { WorkersRegistry } from '../workers/registry.ts';

export type CatalogSource = {
  dataDir: string;
  ledger: Ledger;
  workers: () => WorkersRegistry | undefined;
  workerContext: () => WorkerContext;
  catalogs: Catalogs;
  chain: Pick<BrainChain, 'chain' | 'brains'>;
  /** 可用于 /brain 补全的可用大脑列表（可选）。 */
  brainOptions?: () => { value: string; label?: string }[];
  /** 当前对话 id（可选）：bot 对话只列它的技能；直连对话优先列该 agent 的 ACP 命令。 */
  conv?: string;
};

const firstSentence = (role: string): string => role.trim().split(/(?<=[。！？!?])|\n/)[0]?.trim() ?? '';

/** 固定内置控制面命令（短路执行，不消耗元的大模型轮次）。 */
export function builtinCommands(brainOptions: { value: string; label?: string }[] = []): CommandItem[] {
  return [
    { name: 'stop', label: '停止', description: '立即停掉当前这一轮', kind: 'action' },
    { name: 'pulse', label: '主动开关', description: '打开或关闭元的主动先做与提醒', kind: 'action', hint: 'on | off', options: [{ value: 'on', label: '开启' }, { value: 'off', label: '关闭' }] },
    { name: 'awake', label: '防休眠', description: '开关干活时不让电脑休眠', kind: 'action', hint: 'on | off', options: [{ value: 'on', label: '开启' }, { value: 'off', label: '关闭' }] },
    { name: 'report', label: '汇报方式', description: '切换任务汇报频率', kind: 'action', hint: 'phase | all_done | mute',
      options: REPORT_MODES.map((m) => ({ value: m, label: m === 'phase' ? '每阶段说一声' : m === 'all_done' ? '全做完再说' : '静默' })) },
    { name: 'brain', label: '切换大脑', description: '切换前台接话的模型或档位', kind: 'action', hint: '提供方 [型号] [档位]', ...(brainOptions.length ? { options: brainOptions } : {}) },
    { name: 'undo', label: '撤销设置', description: '撤回最近一次设置改动', kind: 'action' },
    { name: 'status', label: '查看状态', description: '查看当前大脑、运行任务与快捷开关状态', kind: 'action' },
    { name: 'help', label: '命令清单', description: '列出当前可用的 / 命令与 @ 指派对象', kind: 'action' },
  ];
}

/** 构造给前端和后端词法解析器共用的最新命令与参与者目录。 */
export function buildCommandCatalog(src: CatalogSource): CommandsResponse {
  const { dataDir, ledger, catalogs, chain, conv } = src;
  const actions = builtinCommands(src.brainOptions?.() ?? []);
  const seen = new Set(actions.map((c) => c.name.toLowerCase()));

  // 技能一个库，在哪条对话里都全列；bot 常用的排前面。
  const mine = (conv !== undefined && botOfConv(ledger.db, conv)?.skills) || [];
  const allSkills = listSkills(dataDir).sort((a, b) => Number(mine.includes(b.name)) - Number(mine.includes(a.name)));
  const skills: CommandItem[] = [];
  for (const s of allSkills) {
    if (seen.has(s.name.toLowerCase())) continue;
    seen.add(s.name.toLowerCase());
    skills.push({ name: s.name, label: s.name, description: s.description, kind: 'skill' });
  }

  // 兼容 ACP available_commands_update：直连对话优先取对应本机 agent，否则取大脑降级链首位。
  const acpCommands: CommandItem[] = [];
  const convRow = conv !== undefined ? getConv(ledger.db, conv) : undefined;
  const rootAgent = convRow ? agentRoot(ledger.db, convRow)?.agent ?? undefined : undefined;
  const acpIds = rootAgent ? [rootAgent] : chain.chain().slice(0, 1);
  for (const id of acpIds) {
    const provider: BrainProvider | undefined = chain.brains[id];
    for (const c of provider?.availableCommands?.() ?? []) {
      const name = c.name.replace(/^\/+/, '');
      if (!name || seen.has(name.toLowerCase())) continue;
      seen.add(name.toLowerCase());
      acpCommands.push({ name, label: name, description: c.description || `${agentOf(id)?.label ?? id} 命令`, kind: 'acp', source: id, ...(c.hint ? { hint: c.hint } : {}) });
    }
  }

  const participants: ParticipantItem[] = [];
  const usedIds = new Set<string>();
  for (const b of liveBots(ledger.db)) {
    usedIds.add(b.name.toLowerCase());
    participants.push({
      id: b.name,
      label: b.name,
      kind: 'bot',
      description: firstSentence(b.role) || '专岗',
      models: [],
    });
  }

  const reg = src.workers();
  if (reg) {
    const ctx = src.workerContext();
    for (const [name, w] of Object.entries(reg.workers)) {
      if (usedIds.has(name.toLowerCase())) continue;
      usedIds.add(name.toLowerCase());
      const subagent = w.adapter === 'yuan-agent' ? subagentModel(ctx, w) : undefined;
      const defaultModel = w.adapter === 'yuan-agent' ? subagent?.id ?? null : cliModel(ledger, w);
      const models = catalogs.peek(name);
      const family = familyOf(w);
      const modelLabel = subagent?.label ?? defaultModel;
      participants.push({
        id: name,
        // label 也参与 @ 解析；自定义显示名可能和另一个工人的 id 撞名。
        label: w.adapter === 'acp' ? (agentOf(w.agent ?? name)?.label ?? family) : name,
        kind: 'worker',
        description: `${family}${modelLabel ? ` · ${modelLabel}` : ''}`,
        default_model: defaultModel,
        models,
      });
    }
  }

  return { commands: [...actions, ...skills, ...acpCommands], participants };
}
