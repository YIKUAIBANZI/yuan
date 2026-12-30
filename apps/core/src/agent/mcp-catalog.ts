// 连接器目录，一家是两种接法之一。有 url 的点了就连：对方要登录就开网页登录（OAuth 2.1 + PKCE），能动态注册的直接去，
// 不能的带 client，主人先填自己在对方后台建的客户端；有 fields 的先让主人填几格（令牌、key、自家地址），core 拼成规格去连，fields 空着的点了就连。
// 收进来的都真走到过对方的登录页，或不用登录就列得出工具。对方只放行名单里的客户端、或不给动态注册的没收，名单见 TECH B26。
import { CALENDAR_NEEDS, DOCS_NEEDS, DRIVE_NEEDS, GMAIL_NEEDS } from './google-scopes.ts';
import type { PastedSpec, ServerSpec } from './mcp.ts';

type Common = {
  /** 也是 mcp.yaml 里的服务名，工具叫 mcp__<id>__<工具名>；图标是 logos/ 里同名的那个文件。 */
  id: string;
  name: string;
  /** 能碰到什么，一行写得下。 */
  blurb: string;
  category: string;
  /** 名字和说明以外还能搜到它的词。 */
  keywords?: string;
  /** 常用的，单独排在最前面。 */
  popular?: true;
};
export type CatalogField = { id: string; label: string; secret?: true };
type Link = { label: string; url: string };
/** 授权服务器不给动态注册：主人自备客户端。fields 的 id 只有 client_id、client_secret。 */
export type CatalogClient = {
  fields: CatalogField[];
  link: Link;
  /** 不用填，去 link 那一页下载一个文件，元自己读出这几格。hint：在那一页照着点哪几下；label：那个文件叫什么。 */
  file?: { hint: string; label: string };
  /** 回调地址要主人登记到客户端上。 */
  register?: true;
  /** 不给就用对方公布的全部范围。 */
  scope?: string;
  /** 同组共用一个客户端、一次授权全连上，目录里合成一行叫 name。id 不和任何一家重名。整组可以登录几个账号，见 seatOf。
   *  chooser：客户端只有建它的那个账号能用，每个账号都要自己建一份。再登录一个账号时 link 前面接上这一段，先选账号，不然浏览器会用默认的那个打开。 */
  group?: { id: string; name: string; chooser?: string };
  /** 加到授权页地址上的额外参数。 */
  params?: Record<string, string>;
  /** 每个工具要的权限，有其一就行；令牌里没给的那些工具不给元。 */
  needs?: Record<string, string[]>;
};
export type OAuthEntry = Common & { url: string; client?: CatalogClient };
/** spec 拿主人填的值（已 trim、都非空）拼规格；值不对就抛。host：连到哪，给主人看的。
 *  login：这台电脑的 gh 命令行登录过就不用填，直接用它的登录；规格是 spec 拿空值拼的那份，令牌每次连接时现要。 */
export type FilledEntry = Common & { fields: CatalogField[]; link?: Link; host?: string; login?: 'gh'; spec: (values: Record<string, string>) => PastedSpec };
export type CatalogEntry = OAuthEntry | FilledEntry;

/** 连到哪台主机；命令跑起来的、要主人填自家地址的没有。 */
export const hostOf = (at: CatalogEntry | PastedSpec | ServerSpec): string | undefined => ('url' in at ? new URL(at.url).host : 'host' in at ? at.host : undefined);
/** 名字对上的这一台，连的真是目录里这一家没有：谁都能把自己的服务叫 notion。目录里没写主机的只能认名字。 */
export const isEntry = (entry: CatalogEntry, spec: PastedSpec | ServerSpec): boolean => { const host = hostOf(entry); return host === undefined || host === hostOf(spec); };

/** 有组的那几家能登录几个账号，一个账号占一个位置：第一个的服务名和行 id 就是目录里的，第 n 个（n≥2）的后面加 -n。 */
export const seatOf = (id: string): { base: string; n: number } => {
  const m = /^(.+)-([2-9]|[1-9]\d+)$/.exec(id);
  return m ? { base: m[1] as string, n: Number(m[2]) } : { base: id, n: 1 };
};
export const seat = (base: string, n: number): string => (n === 1 ? base : `${base}-${n}`);
/** 目录里叫这个名字的那一家；第 n 个账号的，回的那份 id 也带着 -n。 */
export const entryIn = (catalog: CatalogEntry[], id: string): CatalogEntry | undefined => {
  const exact = catalog.find((e) => e.id === id);
  if (exact) return exact;
  const e = catalog.find((e) => e.id === seatOf(id).base && 'url' in e && e.client?.group);
  return e && { ...e, id };
};

type More = { keywords?: string; popular?: true; client?: CatalogClient };
const top = { popular: true } as const;
const entry = (category: string, id: string, name: string, blurb: string, url: string, more: More = {}): OAuthEntry => ({ id, name, blurb, category, url, ...more });

// 「个人模式」一页里建好项目、开好接口、建好客户端，不用配同意屏也不用审核。
// 桌面类型的客户端认任何本机回调地址，不用登记。
const GOOGLE: CatalogClient = {
  fields: [{ id: 'client_id', label: '客户端 ID' }, { id: 'client_secret', label: '客户端密钥', secret: true }],
  link: { label: '打开 Google', url: 'https://console.cloud.google.com/auth/overview/personal?apis=ws,wsmcp,tasksmcp&clientType=desktop&isAgent=true' },
  file: { hint: '登录后勾选同意，点「继续」，再点「下载 JSON」', label: 'JSON 文件' },
  // 四家的工具靠这六项都用得上，只差建过滤器（create_filter）；不含永久删除和邮箱设置。
  scope: ['gmail.modify', 'calendar.events', 'calendar.calendarlist.readonly', 'drive.readonly', 'drive.file', 'documents'].map((s) => `https://www.googleapis.com/auth/${s}`).join(' '),
  group: { id: 'google', name: 'Google', chooser: 'https://accounts.google.com/AccountChooser?continue=' },
  // 不带这两个，Google 不发刷新令牌，一小时后就得重新授权。
  params: { access_type: 'offline', prompt: 'consent' },
};
const X: CatalogClient = {
  fields: [{ id: 'client_id', label: 'Client ID' }], link: { label: '在 X 开发者后台创建应用', url: 'https://developer.x.com' }, register: true,
  scope: 'tweet.read tweet.write users.read follows.read like.read list.read bookmark.read offline.access',
};
const google = (needs: CatalogClient['needs']): More => ({ client: { ...GOOGLE, needs }, popular: true, keywords: 'google 谷歌' });

const WORK = '办公', NOTE = '笔记', DEV = '开发', MAKE = '创作', DATA = '搜索', LIFE = '生活', PAY = '支付';

// 分类的先后就是界面上分组的先后；一类里常用的在前。
export const CATALOG: CatalogEntry[] = [
  entry(WORK, 'feishu', '飞书', '云文档、知识库和群消息', 'https://mcp.feishu.cn/mcp', { ...top, keywords: 'feishu lark 飞书文档' }),
  entry(WORK, 'tencent-docs', '腾讯文档', '在线文档和表格', 'https://docs.qq.com/openapi/mcp', { ...top, keywords: 'tengxun qq excel' }),
  entry(WORK, 'gmail', 'Gmail', '搜索、读取和发送邮件', 'https://gmailmcp.googleapis.com/mcp/v1', google(GMAIL_NEEDS)),
  entry(WORK, 'google-calendar', 'Google 日历', '日程和空闲时间', 'https://calendarmcp.googleapis.com/mcp/v1', google(CALENDAR_NEEDS)),
  entry(WORK, 'google-drive', 'Google Drive', '搜索和读取文件', 'https://drivemcp.googleapis.com/mcp/v1', google(DRIVE_NEEDS)),
  entry(WORK, 'google-docs', 'Google Docs', '读写文档', 'https://docsmcp.googleapis.com/mcp/v1', google(DOCS_NEEDS)),
  entry(WORK, 'airtable', 'Airtable', '多维表格和记录', 'https://mcp.airtable.com/mcp'),
  entry(WORK, 'dropbox', 'Dropbox', '搜索和读取文件', 'https://mcp.dropbox.com/mcp'),
  entry(WORK, 'miro', 'Miro', '白板和流程图', 'https://mcp.miro.com/'),
  entry(WORK, 'clickup', 'ClickUp', '任务、文档和工时', 'https://mcp.clickup.com/mcp'),
  entry(WORK, 'monday', 'monday.com', '项目看板', 'https://mcp.monday.com/mcp'),
  entry(WORK, 'calendly', 'Calendly', '预约和空闲时间', 'https://mcp.calendly.com', { keywords: '日程' }),
  entry(WORK, 'calcom', 'Cal.com', '预约和空闲时间', 'https://mcp.cal.com/mcp', { keywords: '日程' }),
  entry(WORK, 'granola', 'Granola', '会议笔记和转写', 'https://mcp.granola.ai/mcp'),
  entry(WORK, 'fireflies', 'Fireflies', '会议记录和转写', 'https://api.fireflies.ai/mcp'),
  entry(WORK, 'intercom', 'Intercom', '客服对话和联系人', 'https://mcp.intercom.com/mcp'),
  entry(WORK, 'zapier', 'Zapier', '把其他应用的动作接进来', 'https://mcp.zapier.com/api/v1/connect'),

  entry(NOTE, 'notion', 'Notion', '页面和数据库', 'https://mcp.notion.com/mcp', top),
  entry(NOTE, 'dida365', '滴答清单', '任务、清单、习惯和专注', 'https://mcp.dida365.com', { ...top, keywords: 'dida 待办' }),
  entry(NOTE, 'flomo', 'flomo', '搜索和记录笔记', 'https://flomoapp.com/mcp', { ...top, keywords: '浮墨' }),
  entry(NOTE, 'todoist', 'Todoist', '待办、项目和提醒', 'https://ai.todoist.net/mcp'),
  entry(NOTE, 'ticktick', 'TickTick', '任务、清单、习惯和专注', 'https://mcp.ticktick.com', { keywords: '待办' }),
  entry(NOTE, 'readwise', 'Readwise', '高亮、书摘和稍后读', 'https://mcp2.readwise.io/mcp', { keywords: 'reader' }),
  entry(NOTE, 'raindrop', 'Raindrop.io', '书签和合集', 'https://api.raindrop.io/rest/v2/ai/mcp'),

  { id: 'github', name: 'GitHub', blurb: '仓库、PR、Issue 和 Actions', category: DEV, ...top, host: 'api.githubcopilot.com', login: 'gh',
    fields: [{ id: 'token', label: '访问令牌', secret: true }],
    // 地址里带着要勾的权限，打开就选好了。
    link: { label: '创建访问令牌', url: 'https://github.com/settings/personal-access-tokens/new?name=YUAN&contents=write&issues=write&pull_requests=write&actions=read&expires_in=365' },
    spec: (v) => ({ url: 'https://api.githubcopilot.com/mcp/', headers: v.token ? { Authorization: `Bearer ${v.token}` } : {} as Record<string, string> }) },
  entry(DEV, 'linear', 'Linear', '任务和项目进度', 'https://mcp.linear.app/mcp', { ...top, keywords: 'issue' }),
  entry(DEV, 'vercel', 'Vercel', '部署、日志和域名', 'https://mcp.vercel.com', top),
  entry(DEV, 'supabase', 'Supabase', '数据库、表结构和日志', 'https://mcp.supabase.com/mcp', { keywords: 'postgres' }),
  entry(DEV, 'cloudflare', 'Cloudflare', 'Workers、KV 和 R2', 'https://mcp.cloudflare.com/mcp'),
  entry(DEV, 'sentry', 'Sentry', '报错和堆栈', 'https://mcp.sentry.dev/mcp'),
  entry(DEV, 'atlassian', 'Atlassian', 'Jira 和 Confluence', 'https://mcp.atlassian.com/v2/mcp'),
  entry(DEV, 'gitlab', 'GitLab', '议题、合并请求和流水线', 'https://gitlab.com/api/v4/mcp'),
  entry(DEV, 'context7', 'Context7', '开源库的最新文档', 'https://mcp.context7.com/mcp'),
  entry(DEV, 'deepwiki', 'DeepWiki', '读懂 GitHub 上的仓库', 'https://mcp.deepwiki.com/mcp'),
  entry(DEV, 'huggingface', 'Hugging Face', '模型、数据集和论文', 'https://huggingface.co/mcp?login'),
  entry(DEV, 'netlify', 'Netlify', '站点和部署', 'https://netlify-mcp.netlify.app/mcp'),
  entry(DEV, 'neon', 'Neon', 'Postgres 数据库', 'https://mcp.neon.tech/mcp'),
  entry(DEV, 'planetscale', 'PlanetScale', 'MySQL 和 Postgres 数据库', 'https://mcp.pscale.dev/mcp/planetscale'),
  entry(DEV, 'prisma', 'Prisma', 'Prisma Postgres 数据库', 'https://mcp.prisma.io/mcp'),
  entry(DEV, 'posthog', 'PostHog', '产品数据和功能开关', 'https://mcp.posthog.com/mcp'),
  entry(DEV, 'postman', 'Postman', 'API 集合和环境', 'https://mcp.postman.com/mcp'),
  entry(DEV, 'expo', 'Expo', 'App 构建和文档', 'https://mcp.expo.dev/mcp', { keywords: 'react native' }),
  entry(DEV, 'mslearn', 'Microsoft Learn', '微软官方文档', 'https://learn.microsoft.com/api/mcp', { keywords: 'azure' }),
  entry(DEV, 'aws-docs', 'AWS 文档', 'AWS 官方文档', 'https://knowledge-mcp.global.api.aws', { keywords: 'amazon' }),

  entry(MAKE, 'canva', 'Canva', '搜索、生成和导出设计', 'https://mcp.canva.com/mcp', { ...top, keywords: '可画' }),
  entry(MAKE, 'x', 'X', '信息流、搜索和发帖', 'https://api.x.com/mcp', { client: X, keywords: 'twitter 推特' }),
  entry(MAKE, 'gamma', 'Gamma', '生成演示文稿和网页', 'https://mcp.gamma.app/mcp', { keywords: 'ppt' }),
  entry(MAKE, 'excalidraw', 'Excalidraw', '手绘风格的图', 'https://mcp.excalidraw.com/mcp', { keywords: '白板 流程图' }),
  entry(MAKE, 'framer', 'Framer', '网站页面和内容', 'https://mcp.framer.com/mcp'),
  entry(MAKE, 'webflow', 'Webflow', '网站页面和内容', 'https://mcp.webflow.com/mcp'),
  entry(MAKE, 'wordpress', 'WordPress.com', '文章和站点', 'https://public-api.wordpress.com/wpcom/v2/mcp/v1'),
  entry(MAKE, 'wix', 'Wix', '网站和店铺', 'https://mcp.wix.com/mcp'),
  entry(MAKE, 'producthunt', 'Product Hunt', '新产品和讨论', 'https://mcp.producthunt.com/mcp'),
  entry(MAKE, 'fal', 'fal', '图片和视频生成', 'https://mcp.fal.ai/mcp'),
  entry(MAKE, 'replicate', 'Replicate', '运行开源模型', 'https://mcp.replicate.com/mcp'),
  entry(MAKE, 'runway', 'Runway', '图片和视频生成', 'https://mcp.runwayml.com/mcp'),
  entry(MAKE, 'heygen', 'HeyGen', '数字人视频', 'https://mcp.heygen.com/mcp/v1'),

  entry(DATA, 'exa', 'Exa', '网页搜索和正文提取', 'https://mcp.exa.ai/mcp'),
  entry(DATA, 'firecrawl', 'Firecrawl', '抓取网页内容', 'https://mcp.firecrawl.dev/v2/mcp', { keywords: '爬虫' }),
  entry(DATA, 'apify', 'Apify', '现成的爬虫', 'https://mcp.apify.com', { keywords: '抓取' }),
  entry(DATA, 'brightdata', 'Bright Data', '抓取网页和公开数据', 'https://mcp.brightdata.com/mcp', { keywords: '爬虫' }),
  entry(DATA, 'consensus', 'Consensus', '论文和研究结论', 'https://mcp.consensus.app/mcp', { keywords: '学术' }),
  entry(DATA, 'coingecko', 'CoinGecko', '加密货币行情', 'https://mcp.api.coingecko.com/mcp'),

  { id: 'amap', name: '高德地图', blurb: '地点、路线、路况和天气', category: LIFE, ...top, keywords: 'gaode amap 导航', host: 'mcp.amap.com',
    fields: [{ id: 'key', label: 'Key', secret: true }], link: { label: '获取 Key', url: 'https://console.amap.com/dev/key/app' },
    spec: (v) => ({ url: `https://mcp.amap.com/mcp?key=${encodeURIComponent(v.key as string)}`, headers: {} }) },
  { id: '12306', name: '12306', blurb: '车次、余票和中转', category: LIFE, ...top, keywords: '火车 高铁 tielu', fields: [],
    spec: () => ({ command: 'npx', args: ['-y', '12306-mcp'], env: {} }) },
  entry(LIFE, 'tencent-map', '腾讯地图', '地点、路线和天气', 'https://mcp.map.qq.com/mcp', { keywords: 'tengxun qq 导航' }),
  entry(LIFE, 'variflight', '飞常准', '航班动态、中转和票价', 'https://ai.variflight.com/servers/aviation/mcp', { keywords: 'feichangzhun 机票' }),
  { id: 'didi', name: '滴滴', blurb: '估价、叫车和行程', category: LIFE, keywords: 'didi 打车', host: 'mcp.didichuxing.com',
    fields: [{ id: 'key', label: 'MCP Key', secret: true }], link: { label: '获取 MCP Key', url: 'https://mcp.didichuxing.com' },
    spec: (v) => ({ url: `https://mcp.didichuxing.com/mcp-servers?key=${encodeURIComponent(v.key as string)}`, headers: {} }) },
  entry(LIFE, 'kiwi', 'Kiwi.com', '搜索机票', 'https://mcp.kiwi.com', { keywords: '航班' }),
  entry(LIFE, 'trivago', 'trivago', '酒店比价', 'https://mcp.trivago.com/mcp'),
  { id: 'homeassistant', name: 'Home Assistant', blurb: '灯、空调和门锁', category: LIFE, keywords: '智能家居',
    fields: [{ id: 'url', label: '地址' }, { id: 'token', label: '长期访问令牌', secret: true }],
    spec: (v) => ({ url: new URL('/api/mcp', v.url).href, headers: { Authorization: `Bearer ${v.token}` } }) },

  entry(PAY, 'stripe', 'Stripe', '客户、付款和订阅', 'https://mcp.stripe.com'),
  entry(PAY, 'paypal', 'PayPal', '收款、订单和退款', 'https://mcp.paypal.com/mcp'),
  entry(PAY, 'square', 'Square', '订单、商品和客户', 'https://mcp.squareup.com/mcp'),
];
