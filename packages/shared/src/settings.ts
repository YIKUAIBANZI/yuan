// 设置页的接口（/api/settings/*）。每一页的选项、标签、示例都由 core 给，看板不自己编。
import type { ChannelId } from './channels.ts';
import type { ReportMode } from './index.ts';
import type { BuiltinPolicyPreset, PermissionPolicy, PolicyAction, PolicyEffect } from './policy.ts';

// —— 统一权限策略（执行权限） ——
export type PolicyPresetItem = { id: BuiltinPolicyPreset; label: string; description: string };
export type PolicyActionItem = { id: PolicyAction; label: string; description: string; effect: PolicyEffect; locked?: true };
export type PolicyResponse = {
  policy: PermissionPolicy;
  presets: PolicyPresetItem[];
  effects: { id: PolicyEffect; label: string }[];
  actions: PolicyActionItem[];
};
export type PolicyUpdateRequest =
  | { preset: BuiltinPolicyPreset }
  | { action: PolicyAction; effect: PolicyEffect }
  | { allow_tmp_delete: boolean };

// —— 元能碰哪里 ——
export type AccessLevel = 'read' | 'write' | 'push';
export type AccessCard = {
  /** 绝对路径，改和删都拿它当键。 */
  path: string;
  /** 给人看的写法：家目录写成 ~。 */
  label: string;
  /** folder 普通文件夹；repos 里面放着仓库；repo 自己就是仓库。只有 repo 有「推」这一格；沙盒关着时没有「看」，folder 不列。 */
  kind: 'folder' | 'repos' | 'repo';
  level: AccessLevel;
  /** 这张卡的阶梯有哪几格，从低到高。level 不在里面时一格都不亮。 */
  steps: { id: AccessLevel; label: string }[];
  /** 元自带的（桌面、文稿、下载）：拿不掉，最低是「看」。 */
  builtin?: true;
  /** 工作区：一直能改，阶梯不能动。 */
  locked?: true;
  /** 路径已经不在了。 */
  missing?: true;
};
/** sandbox：工人和元的手进不进沙盒。关着时读写哪里都不拦，只列仓库。 */
export type AccessResponse = { sandbox: boolean; cards: AccessCard[] };

// —— 规则：哪些事先问我 ——
export type RuleRow = { id: string; text: string };
/** floor 是地板三条，只读；rules 是主人写的。 */
export type RulesResponse = { floor: RuleRow[]; rules: RuleRow[]; /** 新规则输入框里的那句示例。 */ hint: string };

// —— 连接器 ——
/** direct 直接用；ask 每次先问；off 不给元用。 */
export type McpToolMode = 'direct' | 'ask' | 'off';
export type McpToolView = {
  name: string;
  /** 给人看的名字：服务自己写的标题，没有就是工具名。 */
  title: string;
  description: string;
  mode: McpToolMode;
  /** 只看不改；界面把它和会改动的分成两组。 */
  readOnly?: true;
  /** 往外发或花钱的：没有「允许」这一档。 */
  locked?: true;
};
export type McpServerView = {
  /** mcp.yaml 里的服务名，接口拿它当键。 */
  name: string;
  /** 给人看的名字。 */
  label: string;
  /** 图标地址；没有就画名字头一个字。 */
  logo?: string;
  /** 目录里那一家的说明；自己加的没有。 */
  blurb?: string;
  /** 怎么连的：命令名，或链接的主机。不带参数、环境变量和请求头。 */
  via: string;
  /** 登录的是哪个账号（邮箱）；对方没告诉我们的没有。同一家连了几个账号时，每个账号各是一台。 */
  account?: string;
  /** 还能再登录一个账号：catalog 里这个 id 的那一项，对它 connect 就是登录下一个账号，DELETE 是不登了。 */
  another?: string;
  /** auth：要主人登录（头一次，或登录失效了）。connecting：正在连：刚启动，或主人点了连接、重试、打开开关；开始和结束都广播。 */
  state: 'on' | 'off' | 'failed' | 'auth' | 'connecting';
  /** 登录页开着，在等主人。 */
  pending?: true;
  /** 上一次没连成的原因，报错只认这一处；再动手、连上、取消、断开就清掉。 */
  why?: string;
  /** 连着，但主人登录时少勾了几项：这么多个工具用不了。再 connect 一次就是重新授权。 */
  denied?: number;
  tools: McpToolView[];
};
/** 要主人填的一格；secret 的是令牌、key 这类。 */
export type McpField = { id: string; label: string; secret?: true };
/** 先填几格才能连的那几家。 */
export type McpForm = {
  fields: McpField[];
  /** 去哪拿这几格的内容。 */
  link?: { label: string; url: string };
  /** 不用填，去 link 那一页下载一个文件就行。hint：在那一页照着点哪几下；label：那个文件叫什么。
   *  POST /api/settings/mcp/:id/file 开始等，文件一到「下载」文件夹，core 读出要的几格，接着打开登录页。 */
  file?: { hint: string; label: string };
  /** 填完还要去网页登录；这个地址要先登记到主人建的那个客户端上。 */
  callback?: string;
  /** 手上已经有客户端（主人刚给过，或同组别家存着）：不带 values 再 connect 就直接去登录；带了新的 values 或新文件就换掉旧的，旧登录页作废。 */
  ready?: true;
};
/** 目录里的一家。available 还没连；file 在等主人把文件下载下来；pending 登录页开着在等主人；connecting 主人点了、正在连；
 *  auth 要重新登录；connected 已经连着。同时有几样时取排在前面的：file、pending、connecting、auth。登录页十分钟过期，到点广播，回到 available 或 auth。 */
export type McpCatalogItem = {
  id: string;
  name: string;
  blurb: string;
  /** 分类；界面按它分组，先后就是第一次出现的先后。 */
  category: string;
  logo?: string;
  /** 连到哪台主机。贴进来的链接和它对上了，就当是这一家。 */
  host?: string;
  /** 名字和说明以外还能搜到它的词。 */
  keywords?: string;
  /** 常用的，单独排在最前面。 */
  popular?: true;
  /** 没有就是点了就连（多半会打开登录页）。有的一直给，直到连上。 */
  form?: McpForm;
  /** 有 form 也能先点一下试：这台电脑的命令行里登录过这一家。 */
  quick?: true;
  state: 'available' | 'file' | 'pending' | 'connecting' | 'connected' | 'auth';
  /** 上一次没连成的原因（文件选错、gh 用不了、登录回来失败都算，登录页过期不算），报错只认这一处；再动手、连上、取消、断开就清掉。 */
  why?: string;
  /** 不是单独一家，是给这一行（id）再登录一个账号的位置：目录和搜索里不列，只给已经连着的那几家的页用。 */
  accountOf?: string;
};
export type McpResponse = {
  servers: McpServerView[];
  catalog: McpCatalogItem[];
  modes: { id: McpToolMode; label: string }[];
  /** 自己加的那个输入框里的提示。 */
  hint: string;
};
/** POST /api/settings/mcp/:id/connect：目录里的一家，或一台已经加上的（暂停了、连不上、要重新登录）。登录页还开着时回的是同一页。
 *  values：form 里填的。app：从元.app 里点的，登录完把它叫回前台。DELETE 同一个地址是不等了：登录页作废，填过的也忘掉，回 McpResponse。 */
export type McpConnectRequest = { values?: Record<string, string>; app?: true };
/** POST /api/settings/mcp/:id/file，回 McpResponse。不带 text 是开始等那个文件；text 是主人自己选的那个文件的内容。读得出来，登录页就由 core 打开。 */
export type McpFileRequest = { text?: string; app?: true };
/** 有 url 就打开它等主人登录；没有就是已经连上了。 */
export type McpConnectResponse = McpResponse & { url?: string };
/** POST /api/settings/mcp：自己加。text 是链接、命令、JSON 配置，或文档里给 Claude Code、Codex 的那句 mcp add。
 *  token：这台不支持网页登录、又要访问令牌时再补。 */
export type McpAddRequest = { text: string; name?: string; token?: string; app?: true };
/** added：加上的服务名；failed：一次贴了几台、其中没加上的。 */
export type McpAddResponse = McpConnectResponse & { added: string[]; failed: { name: string; why: string }[] };
/** 一台都没加上。token：缺的是访问令牌，界面露出那一格再交一次。 */
export type McpAddError = { error: string; token?: true };
/** GET /api/settings/mcp/search?q=：目录以外的，从 MCP 官方登记处搜。url 原样交给 McpAddRequest.text。 */
export type McpFound = { name: string; blurb: string; host: string; url: string };
export type McpSearchResponse = { results: McpFound[] };

// —— 搜索 ——
/** GET /api/settings/search：样子和连接器目录里的一家一样，一起排。PUT /:id { key } 验过才存，DELETE /:id 移除，都回整份。 */
export type SearchResponse = { providers: SearchProvider[] };
/** fixed：key 写在配置文件指的环境变量里，看板上不给改。 */
export type SearchProvider = McpCatalogItem & { fixed?: true };

// —— 浏览器：core 自带的那台，按网站定权限 ——
/** allow 直接用；ask 进这个站时问一次；block 不许去。 */
export type SiteMode = 'allow' | 'ask' | 'block';
/** site 是主机名，连带它的子域；多条都中取最长的。都不中按 default。 */
export type BrowserSites = { default: Exclude<SiteMode, 'block'>; rules: { site: string; mode: SiteMode }[] };
/** GET /api/settings/browser；core 没带浏览器时 404。 */
export type BrowserResponse = {
  state: 'on' | 'off' | 'failed';
  /** failed 时的那句原因。 */
  why?: string;
  sites: BrowserSites;
  modes: { id: SiteMode; label: string }[];
  /** 默认档那一行的名字。 */
  other: string;
  /** 加网站那个输入框里的提示。 */
  hint: string;
  /** 登录窗口：有窗口的 Chrome，和元的浏览器同一个资料夹，主人在里面登录；开着时元用不了浏览器。core 没带时没有。
   *  title 是那一行的名字，state 是开着时名字下面那句（warn：登不进去，要换条路），action 是按钮上的字；选了 Profile 不用登录窗口，没有 action。 */
  window?: { title: string; open: boolean; state?: string; warn?: true; action?: string };
  /** 元的浏览器用哪份登录：value 是 null 用元的独立环境；否则是本机浏览器里的一个 Profile，经扩展连过去，不复制也不改它。
   *  browsers 是有 Profile 的浏览器，bundle 用来取应用图标。options 每次现扫本机；group 对上 browsers 里的 name，email 是这个 Profile 登录的账号，note 是独立环境名字下面的字。选中的那个找不到了也列着。core 没带时没有。
   *  status 选了 Profile 才有：连没连上、缺什么；using 是有活正拿着它；action 是接着该点的那一下，hint 是要照着做的那一句，install 表示那句说的是装扩展的两步。 */
  profile?: {
    label: string; value: string | null; refresh: string;
    browsers: ComputerApp[];
    options: { id: string | null; label: string; group?: string; email?: string; note?: string }[];
    status?: { ok: boolean; busy?: true; using?: true; text: string; hint?: string; install?: true; action?: { id: BrowserProfileAction; label: string } };
  };
  /** 主人自己的 Chrome：元认他开着的标签页，自己开的收进一个标签组。core 没带时没有。
   *  link 是扩展那一行，开着才有；没连上时带去安装的按钮和照着做的那一句。 */
  chrome?: { title: string; label: string; on: boolean; why?: string; link?: { label: string; ok: boolean; state: string; action?: string; hint?: string } };
};
/** PUT /api/settings/browser：元自己那台的开关、换 Profile、主人的 Chrome 的开关，或整份网站权限；site 可以是主机名或整个网址，core 取主机名。
 *  POST /api/settings/browser/extension：打开 Chrome 的扩展页，在访达里选中要拖进去的文件夹，回整页。 */
export type BrowserRequest = { on: boolean } | { profile: string | null } | { chrome: boolean } | { sites: BrowserSites };
/** connect：在选中的 Profile 里打开一页认出它；install：在那个 Profile 里打开扩展页，在访达里选中扩展文件夹。 */
export type BrowserProfileAction = 'connect' | 'install';
/** POST /api/settings/browser/profile：status 里那个按钮，回整页；浏览器打不开回 500 带原因。换 Profile 走上面的 PUT：找不到回 400，登录窗口开着、别的活正在用回 409，都带原因。 */
export type BrowserProfileRequest = { action: BrowserProfileAction };
/** POST /api/settings/browser/window：开或关登录窗口，回整页 BrowserResponse；开不起来回 500 带原因。 */
export type BrowserWindowRequest = { open: boolean };

// —— 电脑操控：core 自带的那台，截图加按坐标点，按应用定权限 ——
/** bundle 是应用的 bundle id，name 是主人看得见的名字。 */
export type ComputerApp = { bundle: string; name: string };
/** 一项系统权限：granted 时 state 是「已授予」；没授予时 action 是去要的那个按钮上的字。 */
export type ComputerPermission = { id: 'screen' | 'accessibility'; label: string; granted: boolean; state: string; action?: string };
/** GET /api/settings/computer；core 没带这台时 404。permissions 只在开着时有。 */
export type ComputerResponse = {
  state: 'on' | 'off' | 'failed';
  /** failed 时的那句原因（编不了助手、连不上）。 */
  why?: string;
  permissions?: ComputerPermission[];
  /** 开关下面那句。 */
  line: string;
  /** 先问我的应用：进这个应用时问一次，别的直接用。 */
  apps: ComputerApp[];
  titles: { apps: string };
};
/** PUT /api/settings/computer：开关、或整份先问我的应用。 */
export type ComputerRequest = { on: boolean } | { apps: ComputerApp[] };
/** GET /api/settings/computer/apps：本机装的全部应用，按名字排；挑和搜都在看板里做。图标在 /api/settings/computer/apps/<bundle>/icon（PNG）。 */
export type ComputerAppsResponse = { apps: (ComputerApp & { running: boolean })[] };

// —— 汇报方式、主动消息发到哪 ——
export type ReportOption = { id: ReportMode; label: string; /** 示例气泡里元会说的几句；一句都不说就是空的。 */ sample: string[] };
export type NotifyChannel = { id: ChannelId; label: string };
export type NotifyResponse = {
  report: { mode: ReportMode; options: ReportOption[] };
  /** 已连上的渠道，按主动消息的先后。 */
  channels: NotifyChannel[];
};

// —— 主人 ——
/** GET、PUT /api/settings/owner：怎么称呼主人，最多 20 字；空串是没设。 */
export type OwnerResponse = { name: string };

// —— 用量和上限 ——
/** 1y 是最近 53 周。 */
export type UsageRangeId = '7d' | '30d' | '90d' | '1y';
/** 四种词元各多少（或各花多少美元）。input 是没走缓存的输入。 */
export type UsageSplit = { input: number; cache_read: number; cache_write: number; output: number };
/** 一天或一个钟点用了多少。没有单价的不算进 usd。 */
export type UsagePoint = { tokens: number; usd: number };
/** 一家（Claude、Codex、DeepSeek…）在所选的这段里用了多少。 */
export type UsageFamily = {
  id: string;
  label: string;
  /** 用第几种数据色（从 0 起）。同一家不管选哪段时间都是同一个。 */
  tone: number;
  tokens: number;
  /** 这家花了多少；一个词元都没有单价时是 null。 */
  usd: number | null;
  /** 几轮对话、几张票。 */
  turns: number;
  tickets: number;
  /** 选了某一天才有：0 点到 23 点，24 格。 */
  hours?: UsagePoint[];
};
export type UsageRow = { key: string; label: string; tokens: number; usd: number | null };
/** 一个型号；family 是 UsageFamily.id。 */
export type UsageModel = UsageRow & { family: string };
/** 日历：按周一对齐，最后一天是今天。7 天、30 天、90 天都给 14 周，1 年给 53 周。不随选的哪一天变。 */
export type UsageCalendar = {
  /** YYYY-MM-DD，本地时区，旧的在前。 */
  days: string[];
  /** 最早有记录的那天，可以早于 days 的头一天；一条都没有是 null。 */
  since: string | null;
  /** 这些天里用过的每一家，用得多的在前；points 和 days 一一对应。 */
  families: { id: string; label: string; tone: number; points: UsagePoint[] }[];
};
/** 订阅的一条额度。 */
export type UsageQuota = {
  /** 这家自己的窗口名，当键。 */
  window: string;
  /** 给人看的：「5 小时」「每周」「每周 · Opus」。 */
  label: string;
  /** 5 小时的是 short，每周的是 week；只管一个型号的和别的窗口没有。 */
  slot?: 'short' | 'week';
  /** 还剩百分之几，0–100。 */
  left_pct: number;
  /** 这个周期已经走过多少，0–1；不知道窗口多长时没有。 */
  elapsed?: number;
  resets_at: string | null;
  /** 这个数是什么时候读到的。 */
  read_at: string;
};
export type UsageQuotaGroup = { id: string; label: string; tone: number; quotas: UsageQuota[] };
export type UsageLimit = {
  /** 现在的上限；没设是 null。 */
  tokens: number | null;
  /** 这条刻度尺画到多大。 */
  max: number;
  /** 刻度吸附的步长。 */
  step: number;
  /** 条上实心那一段：今天用了多少（每天），或最近最大的一张票用了多少（每张票）。 */
  used: number;
};
/** 每月最多花多少，美元。只算走 API 密钥真花出去的，订阅的不算。 */
export type UsageMonthLimit = {
  usd: number | null;
  max: number;
  step: number;
  /** 这个自然月（本地时区）花了多少。 */
  used: number;
  /** 走 API 但没有单价、没算进 used 的词元。 */
  unpriced_tokens: number;
};
/** GET /api/settings/usage?range=&day=：两个参数都可以不给（7d、不选哪天）。给了 day（YYYY-MM-DD），total、families、split、models、roles 只算那一天。POST /api/settings/usage/refresh 向能按需读额度的那几家重读一次，读完回 204，页面自己再 GET。 */
export type UsageResponse = {
  range: UsageRangeId;
  /** 记满 90 天才有 1 年。 */
  ranges: { id: UsageRangeId; label: string }[];
  day?: string;
  total: {
    tokens: number;
    /** 一个词元都没有单价时是 null。 */
    usd: number | null;
    /** 里面有按公开单价估的（订阅的那几家）。 */
    estimated: boolean;
    /** 没有单价、没算进 usd 的词元。 */
    unpriced_tokens: number;
    turns: number;
    tickets: number;
  };
  /** 用得多的在前。 */
  families: UsageFamily[];
  split: { tokens: UsageSplit; usd: UsageSplit | null };
  models: UsageModel[];
  /** 用在哪：对话、工人、整理记忆…… */
  roles: UsageRow[];
  calendar: UsageCalendar;
  limits: { ticket: UsageLimit; day: UsageLimit; month: UsageMonthLimit };
  /** 订阅额度：读到几条给几条，周期已经过了的不给。一条都没有是空数组。 */
  quotas: UsageQuotaGroup[];
};
/** PUT /api/settings/usage/limits：给哪个改哪个，null 是不设上限。ticket、day 是词元，month 是美元。 */
export type UsageLimitsRequest = { ticket?: number | null; day?: number | null; month?: number | null };

// —— 左栏底下的额度小窗 ——
export type QuotaWindow = {
  /** 还剩百分之几，0–100。 */
  left_pct: number;
  resets_at: string | null;
  read_at: string;
};
/** 小窗里的一行。订阅的有 short（5 小时）、week（每周），至少一样；按量付费的只有 balance。 */
export type QuotaRow = {
  id: string;
  label: string;
  /** 一家有几组额度时是哪一组（Antigravity 的 Gemini）。 */
  group?: string;
  icon?: string;
  short?: QuotaWindow;
  week?: QuotaWindow;
  /** 账户余额；null 是还没读到。empty：余额不够调用了。 */
  balance?: { text: string; empty: boolean } | null;
};
/** GET /api/settings/quota 是记着的；POST /api/settings/quota/refresh 向各家现读一次再回。topups：列出来的几家去哪加额度。 */
export type QuotaResponse = { rows: QuotaRow[]; topups: { label: string; url: string }[] };

// —— 设备和登录 ——
export type DeviceView = { id: string; label: string; current: boolean; online: boolean; last_seen: string | null; created_at: string };
/** pair 是在新设备上打开看板的那条命令；phone 是配了中继，能连手机。 */
export type DevicesResponse = { devices: DeviceView[]; pair: string; phone?: true };
/** POST /api/settings/devices/phone：手机相机扫的那张码里的链接。 */
export type PhoneInvite = { link: string; expires_at: string };

// —— 这台 Mac ——
export type MacResponse = {
  autostart: boolean;
  /** on 是开关；awake 是这会儿真的在撑着不睡。 */
  keep_awake: { on: boolean; awake: boolean };
  awake_plugged: boolean;
};

// —— 版本 ——
/** GET /api/settings/update：有比这份新的才给 latest 和 url（下载页）；没有新的、没问到都只有 current。 */
export type UpdateResponse = { current: string; latest?: string; url?: string };

// —— 元在聊天里替主人改的设置 ——
export type SettingChangeView = {
  id: number;
  /** 是哪一轮对话里改的：这一行挂在那句回话下面。 */
  turn_id: string | null;
  /** 改了什么，一句话：「汇报方式改成：全做完再说」。 */
  text: string;
  undone: boolean;
};
/** GET /api/settings/changes：元最近改的；POST /api/settings/changes/:id/undo 改回去。 */
export type SettingChangesResponse = { changes: SettingChangeView[] };

/** 改设置没成时统一的回法。 */
export type SettingsError = { error: string };
/** 设置改了（看板上改的，或元在聊天里改的）：开着的设置页重新拉一次。 */
export type SettingsStreamEvent = { type: 'settings.changed'; data: { key: string } };
