// 设置页的接口，一页一个文件，全挂在 /api/settings/ 下；会话检查由 mountBoard 的 /api/* 中间件负责。
import type { Hono } from 'hono';
import type { CoreEvent } from '@yuan/shared';
import type { ApiModel } from '../agent/brain/api-models.ts';
import type { Balance } from '../agent/brain/balance.ts';
import type { McpHub } from '../agent/mcp.ts';
import type { BrowserWindow } from '../agent/mcp-browser.ts';
import type { ChromeDesk } from '../chrome/desk.ts';
import type { Profiles } from '../chrome/profiles.ts';
import type { ChannelManager } from '../channels/manager.ts';
import type { Ledger } from '../ledger/db.ts';
import type { DesktopPort } from '../platform/index.ts';
import type { RunSecurity } from '../secrets.ts';
import { pulseView } from '../pulse/store.ts';
import { mountAccess } from './access.ts';
import { mountBrowser } from './browser.ts';
import { mountChanges } from './changes.ts';
import { mountComputer } from './computer.ts';
import { mountDevices } from './devices.ts';
import type { Phones } from '../phone/phones.ts';
import { mountLooks } from './looks.ts';
import { mountMac } from './mac.ts';
import { mountMcp } from './mcp.ts';
import { mountNotify } from './notify.ts';
import { mountOwner } from './owner.ts';
import { mountPolicy } from './policy.ts';
import { mountQuota } from './quota.ts';
import { mountRules } from './rules.ts';
import { mountSearch } from './search.ts';
import { applySettings, setSetting, type Actor, type Live, type SettingKey, type SettingValues } from './store.ts';
import { mountUpdate } from './update.ts';
import { mountUsage } from './usage.ts';

export type SettingsDeps = {
  dataDir: string; ledger: Ledger; live: Live; env: NodeJS.ProcessEnv;
  mcp: McpHub; channels: ChannelManager; desktop: DesktopPort;
  emit: (event: CoreEvent) => void;
  /** 搜索的 key 存哪；测试和看板 e2e 给假的，不给就是真钥匙串。 */
  runSecurity?: RunSecurity;
  /** 用量页认工人用的是哪家的模型（自带工人走模型页的 API 模型）。 */
  apiModels: () => ApiModel[];
  /** 用量页打开或点刷新：向能按需读额度的那几家现读一次，记进 quota_samples。 */
  quota?: () => Promise<void>;
  /** 现查一次 DeepSeek 的账户余额；没存 key 是 null。 */
  balance?: () => Promise<Balance | null>;
  /** 浏览器页的登录窗口；只有真入口给。 */
  browserWindow?: BrowserWindow;
  /** 主人自己的 Chrome；只有真入口给。 */
  chrome?: ChromeDesk;
  /** 「元的浏览器」能选的本机 Profile；只有真入口给。 */
  profiles?: Profiles;
  /** 从元.app 点的网页登录完了，把它叫回前台；只有真入口给。 */
  front?: () => void;
  /** MCP 登记处的地址；测试给假的，不给就是官方那个。 */
  mcpRegistry?: string;
  /** 连着的手机；配了中继才有。 */
  phones?: Phones;
};

/** 改一项设置：记账、盖到运行中的配置上、告诉开着的看板。各页的写接口都走它。 */
export function change<K extends SettingKey>(deps: Pick<SettingsDeps, 'ledger' | 'live' | 'emit'>, key: K, value: SettingValues[K], actor: Actor = 'owner', opts: { turnId?: string; before?: SettingValues[K] } = {}): number {
  const id = setSetting(deps.ledger, key, value, actor, opts);
  applySettings(deps.ledger, deps.live);
  deps.emit({ type: 'settings.changed', data: { key } });
  // 看板上那一拍的开关在自己的卡片里，不在设置页：一并推过去，元在聊天里改的也跟得上。
  if (key === 'pulse') deps.emit({ type: 'pulse.updated', data: pulseView(deps.ledger, deps.live.config.timezone, new Date()) });
  return id;
}

export function mountSettings(app: Hono, deps: SettingsDeps): void {
  mountAccess(app, deps);
  mountPolicy(app, deps);
  mountRules(app, deps);
  mountMcp(app, deps);
  mountSearch(app, deps);
  mountBrowser(app, deps);
  mountComputer(app, deps);
  mountNotify(app, deps);
  mountLooks(app, deps);
  mountOwner(app, deps);
  mountUsage(app, deps);
  mountQuota(app, deps);
  mountDevices(app, deps);
  mountMac(app, deps);
  mountUpdate(app, deps);
  mountChanges(app, deps);
}
