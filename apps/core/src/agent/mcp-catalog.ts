// 连接器目录，一家是三种接法之一：有 url 的走 MCP 标准网页授权（OAuth 2.1 + PKCE），能动态注册的点了就开授权页，
// 不能的带 client，主人先填自己在对方后台建的客户端再去授权；有 fields 的让主人填几格（令牌、key、自家地址），core 拼成规格去连，fields 为空的点了就连。
import type { PastedSpec } from './mcp.ts';
import { BRAND_ICONS } from './mcp-icons.ts';

type Common = {
  /** 也是 mcp.yaml 里的服务名，工具叫 mcp__<id>__<工具名>。 */
  id: string;
  name: string;
  blurb: string;
  category: string;
  /** 24×24 单色标的 path d。 */
  icon?: string;
};
export type CatalogField = { id: string; label: string; secret?: true };
/** 授权服务器不给动态注册：主人自备客户端。fields 的 id 只有 client_id、client_secret。 */
export type CatalogClient = {
  fields: CatalogField[];
  keyUrl: string;
  /** 不给就用对方公布的全部范围。 */
  scope?: string;
  /** 同组共用一个客户端、一次授权全连上，目录里合成一行叫 name。id 不和任何一家重名。 */
  group?: { id: string; name: string };
  /** 加到授权页地址上的额外参数。 */
  params?: Record<string, string>;
};
export type OAuthEntry = Common & { url: string; client?: CatalogClient };
/** keyUrl：钥匙去哪拿。spec 拿主人填的值（已 trim、都非空）拼规格；值不对就抛。 */
export type FilledEntry = Common & { fields: CatalogField[]; keyUrl?: string; spec: (values: Record<string, string>) => PastedSpec };
export type CatalogEntry = OAuthEntry | FilledEntry;

/** 组那一行的标。 */
export const groupIcon = (id: string): string | undefined => BRAND_ICONS[id];
const icon = (id: string) => (BRAND_ICONS[id] ? { icon: BRAND_ICONS[id] } : {});
const entry = (id: string, name: string, category: string, blurb: string, url: string, client?: CatalogClient): OAuthEntry =>
  ({ id, name, blurb, category, url, ...(client && { client }), ...icon(id) });
const filled = (id: string, name: string, category: string, blurb: string, fields: CatalogField[], spec: FilledEntry['spec'], keyUrl?: string): FilledEntry =>
  ({ id, name, blurb, category, fields, spec, ...(keyUrl && { keyUrl }), ...icon(id) });

const GOOGLE: CatalogClient = {
  fields: [{ id: 'client_id', label: '客户端 ID' }, { id: 'client_secret', label: '客户端密钥', secret: true }],
  keyUrl: 'https://console.cloud.google.com/auth/clients', group: { id: 'google', name: 'Google' },
  // 不带这两个，Google 不发刷新令牌，一小时后就得重新授权。
  params: { access_type: 'offline', prompt: 'consent' },
};
const X: CatalogClient = {
  fields: [{ id: 'client_id', label: 'Client ID' }], keyUrl: 'https://developer.x.com',
  scope: 'tweet.read tweet.write users.read follows.read like.read list.read bookmark.read offline.access',
};

// 分类的先后就是界面上分组的先后。
export const CATALOG: CatalogEntry[] = [
  entry('gmail', 'Gmail', '沟通联络', '搜邮件、读邮件、写草稿和发信', 'https://gmailmcp.googleapis.com/mcp/v1', GOOGLE),
  entry('google-calendar', 'Google 日历', '沟通联络', '查日程、找空闲、建和改日程', 'https://calendarmcp.googleapis.com/mcp/v1', GOOGLE),
  entry('intercom', 'Intercom', '沟通联络', '查客服对话和联系人', 'https://mcp.intercom.com/mcp'),

  entry('notion', 'Notion', '笔记与任务', '搜索、读写页面和数据库', 'https://mcp.notion.com/mcp'),
  entry('todoist', 'Todoist', '笔记与任务', '待办、项目和提醒', 'https://ai.todoist.net/mcp'),
  entry('google-drive', 'Google Drive', '笔记与任务', '搜文件、读文件、存文件', 'https://drivemcp.googleapis.com/mcp/v1', GOOGLE),
  entry('google-docs', 'Google Docs', '笔记与任务', '读文档、改文档', 'https://docsmcp.googleapis.com/mcp/v1', GOOGLE),

  filled('github', 'GitHub', '开发', '仓库、PR、Issue、Actions', [{ id: 'token', label: '个人访问令牌', secret: true }],
    (v) => ({ url: 'https://api.githubcopilot.com/mcp/', headers: { Authorization: `Bearer ${v.token}` } }),
    'https://github.com/settings/personal-access-tokens'),
  entry('linear', 'Linear', '开发', '查议题、建议题、跟项目', 'https://mcp.linear.app/mcp'),
  entry('vercel', 'Vercel', '开发', '项目、部署、域名和日志', 'https://mcp.vercel.com'),
  entry('sentry', 'Sentry', '开发', '查报错、看堆栈、找原因', 'https://mcp.sentry.dev/mcp'),
  entry('atlassian', 'Atlassian', '开发', 'Jira 的工单、Confluence 的页面', 'https://mcp.atlassian.com/v2/mcp'),
  entry('cloudflare', 'Cloudflare', '开发', '管 Workers、KV、R2 和账号里的资源', 'https://mcp.cloudflare.com/mcp'),
  entry('huggingface', 'Hugging Face', '开发', '搜模型、数据集和论文，调用 Spaces', 'https://huggingface.co/mcp?login'),

  entry('stripe', 'Stripe', '钱', '查客户、付款和订阅', 'https://mcp.stripe.com'),
  entry('paypal', 'PayPal', '钱', '收款、订单和退款', 'https://mcp.paypal.com/mcp'),

  filled('amap', '高德地图', '出行生活', '搜地点、算路线、看路况和天气', [{ id: 'key', label: 'Key', secret: true }],
    (v) => ({ url: `https://mcp.amap.com/mcp?key=${encodeURIComponent(v.key as string)}`, headers: {} }),
    'https://console.amap.com/dev/key/app'),
  filled('12306', '12306', '出行生活', '查车次、余票和中转', [],
    () => ({ command: 'npx', args: ['-y', '12306-mcp'], env: {} })),
  entry('variflight', '飞常准', '出行生活', '查航班动态、中转和票价', 'https://ai.variflight.com/servers/aviation/mcp'),
  filled('didi', '滴滴', '出行生活', '估价、叫车、看行程', [{ id: 'key', label: 'MCP Key', secret: true }],
    (v) => ({ url: `https://mcp.didichuxing.com/mcp-servers?key=${encodeURIComponent(v.key as string)}`, headers: {} }),
    'https://mcp.didichuxing.com'),

  filled('homeassistant', 'Home Assistant', '家居', '灯、空调、门锁和家里的设备',
    [{ id: 'url', label: '地址' }, { id: 'token', label: '长期访问令牌', secret: true }],
    (v) => ({ url: new URL('/api/mcp', v.url).href, headers: { Authorization: `Bearer ${v.token}` } })),

  entry('x', 'X', '内容', '看信息流、搜帖子、发帖', 'https://api.x.com/mcp', X),
  entry('canva', 'Canva', '内容', '搜设计、生成设计、导出', 'https://mcp.canva.com/mcp'),
];
