// 设置的存取：主人在看板（或让元在聊天里）改过的值记在 settings 表，盖过 yaml 里写的。
// yaml 在启动时读成对象传给各处；这里把表里的值盖到这些运行中的对象上，所以改完不用重启。
import type { BrainId, BrainModelPrefs, BrainPick, BrowserSites, ChannelId, ComputerApp, Look, PermissionPolicy, ReportMode, WelcomeStep } from '@yuan/shared';
import { DEFAULT_PERMISSION_POLICY, normalizePermissionPolicy } from '@yuan/shared';
import type { AddedAgent } from '../agent/brain/catalog.ts';
import { JEV_KEY } from '../config.ts';
import { platform } from '../platform/index.ts';
import type { Config, WatchdogConfig } from '../config.ts';
import type { Ledger } from '../ledger/db.ts';
import type { WorkersRegistry } from '../workers/registry.ts';

/** month_usd 是每月走 API 密钥最多花多少美元；以前存的没有这个键，也是不设。 */
export type Budget = { ticket_tokens: number | null; day_tokens: number | null; month_usd?: number | null };
export type Rule = { id: string; text: string };
/** 表里有哪些键、各是什么形状。 */
export type SettingValues = {
  'hands.read': string[];
  'hands.write': string[];
  'workers.push': WorkersRegistry['push'];
  'workers.sandbox': boolean;
  'rules': Rule[];
  'report.mode': ReportMode;
  'channels.order': string[];
  /** 主人断开的渠道（靠密钥连的）：密钥留着，重启也不连，点「连接」才去掉。 */
  'channels.off': ChannelId[];
  'agent.name': string;
  /** 怎么称呼主人；没设过或空串就不写进人设。 */
  'owner.name': string;
  /** 元的头像；没设过是双旋钮淡紫。 */
  'agent.look': Look;
  'budget': Budget;
  'mac.keep_awake': boolean;
  'mac.awake_plugged': boolean;
  /** 模型页接的 Jev（判断意图）；null 是主人断开了，yaml 里写着也不用。密钥固定在钥匙串 yuan/jev-key。 */
  'models.intent': { model: string; base_url: string } | null;
  /** 整理记忆这些后台调用用哪家：deepseek 是配置文件那家，api-… 是模型页加的，claude、codex 是订阅 CLI。 */
  'models.consolidate': string;
  /** 整理记忆选订阅 CLI 时主人点的型号和档位；null 是没点过，跟这家的默认走。 */
  'models.consolidate_pick': BrainPick | null;
  /** 系统回复（被打断、停了一轮、审批回执等）用哪家；null 是默认（跟当前大脑的型号、medium 档走）。 */
  'models.notice': BrainId | null;
  /** 系统回复选订阅 CLI 时主人点的型号和档位；null 是没点过，用这家默认型号的 medium 档。 */
  'models.notice_pick': BrainPick | null;
  /** 各家当大脑时专门挑的模型和档位；没有的当大脑也用它自己的默认（brain_picks）。 */
  'brain.picks': Record<BrainId, BrainPick>;
  /** 主人停用的几家：留在模型页上，不当大脑、不当工人。 */
  'brain.off': BrainId[];
  /** 主人挑来当大脑的几家和先后；连着、没停用的才算数。 */
  'brain.chain': BrainId[];
  /** 本机 agent 的显示名；没有就是它本来的名字。 */
  'brain.labels': Record<BrainId, string>;
  /** 各家型号的偏好：关掉的、星标的、拖过的先后。 */
  'brain.models': Record<BrainId, BrainModelPrefs>;
  /** 主人自己加的 agent：填命令加的和从 ACP 登记处加的。 */
  'brain.agents': AddedAgent[];
  /** 自带浏览器按网站定的档；没设过是全都直接用。 */
  'browser.sites': BrowserSites;
  /** 元的浏览器用本机哪个 Profile（`<浏览器>/<目录名>`）；null 或没设过是独立环境。 */
  'browser.profile': string | null;
  /** 每个 Profile 里装的扩展是哪一份（扩展自己起的编号），认过一次就记住。 */
  'browser.links': Record<string, string>;
  /** 电脑操控里先问我的应用：进去时问一次，别的直接用。没设过是「密码」和「钥匙串访问」。 */
  'computer.ask': ComputerApp[];
  /** 元每小时自己看一眼：先做他说了要做的、看到他要看的就说。没设过算开。 */
  'pulse': boolean;
  /** 统一执行权限策略（PDP 真相源：预设、三态动作规则与 /tmp 删除豁免）。 */
  'permissions.policy': PermissionPolicy;
  /** 第一次用的引导走到哪一步；跳过也是 done。 */
  'welcome.step': WelcomeStep | 'done';
};
export type SettingKey = keyof SettingValues;
export type Actor = 'owner' | 'yuan';
/** core 启动时读进来、各处一直拿着的配置。 */
export type Live = { config: Config; workers: WorkersRegistry; watchdog: WatchdogConfig; policy?: PermissionPolicy };

export function getPermissionPolicy(ledger: Pick<Ledger, 'db'>): PermissionPolicy {
  try {
    return normalizePermissionPolicy(getSetting(ledger, 'permissions.policy'));
  } catch {
    return { ...DEFAULT_PERMISSION_POLICY, rules: { ...DEFAULT_PERMISSION_POLICY.rules } };
  }
}

export function getSetting<K extends SettingKey>(ledger: Pick<Ledger, 'db'>, key: K): SettingValues[K] | undefined {
  const row = ledger.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
  return row ? JSON.parse(row.value) as SettingValues[K] : undefined;
}

/** 记下新值并留一条流水；返回流水号（撤销用）。
 *  opts.before：表里没有旧值时，流水里记它（改之前实际生效的值，比如 yaml 里的），撤销才有东西可改回去。 */
export function setSetting<K extends SettingKey>(ledger: Pick<Ledger, 'db'>, key: K, value: SettingValues[K], actor: Actor = 'owner', opts: { turnId?: string; before?: SettingValues[K] } = {}): number {
  return ledger.db.transaction(() => {
    const at = new Date().toISOString();
    const before = (ledger.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined)?.value ?? (opts.before === undefined ? null : JSON.stringify(opts.before));
    const after = JSON.stringify(value);
    ledger.db.prepare('INSERT INTO settings(key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at').run(key, after, at);
    return Number(ledger.db.prepare('INSERT INTO setting_changes(key, before, after, actor, at, turn_id) VALUES (?, ?, ?, ?, ?, ?)').run(key, before, after, actor, at, opts.turnId ?? null).lastInsertRowid);
  })();
}

/** 把表里的值盖到运行中的配置上。启动时调一次，每次改完再调。没设过的键不动，仍是 yaml 的值。 */
export function applySettings(ledger: Ledger, live: Live): void {
  const { config, workers, watchdog } = live;
  const read = getSetting(ledger, 'hands.read'); if (read) config.hands.read = read;
  const write = getSetting(ledger, 'hands.write'); if (write) config.hands.write = write;
  const push = getSetting(ledger, 'workers.push'); if (push) workers.push = push;
  const sandbox = getSetting(ledger, 'workers.sandbox'); if (sandbox !== undefined) workers.sandbox = sandbox && platform.info.can.sandbox;
  const mode = getSetting(ledger, 'report.mode'); if (mode) config.report.default_mode = mode;
  const name = getSetting(ledger, 'agent.name'); if (name) config.agent.name = name;
  const budget = getSetting(ledger, 'budget'); if (budget) watchdog.budget.tokens = budget.ticket_tokens;
  const intent = getSetting(ledger, 'models.intent'); if (intent !== undefined) config.models.intent = intent ? { ...intent, key: JEV_KEY } : undefined;
  live.policy = getPermissionPolicy(ledger);
}
