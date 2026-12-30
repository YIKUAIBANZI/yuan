// 浏览器和电脑操控的工具说明、工人的任务书里共用的几句：先走哪条路，文件怎么传。
export const ROUTE = '有官方命令行或接口能做的先用它（比如部署到 Cloudflare Pages 用 `wrangler pages deploy <目录>`，给的是目录，不是 zip）；非得在登录着的网页上点才用浏览器，再不行才用电脑操控。部署、发布要主人明说或点过头才做。';
const LOGIN = '碰到要登录的页面别硬登，别替主人填账号密码，停下来告诉他：在设置里打开「你的 Chrome」，或给「元的浏览器」选登录过的 Profile。';
/** 用哪台浏览器，写在独立环境那台的 browser_navigate 说明里；工人也看这份，但只有这一台。profile 是主人选的 Profile，没选是 null。 */
export const browserOrder = (profile: string | null) => `用哪台浏览器：主人点名的最先。没点名：${profile === null
  ? '主人的 Chrome（chrome）连着就先用它；你没有它的工具、或它没连上'
  : `先用主人选的 Profile「${profile}」（profile）；你没有它的工具`}，就用这台，查公开网页够用。${LOGIN}`;
/** 选中的 Profile 那台自己的 open_tab 说明。 */
export const profileFirst = (profile: string) => `现在选的是「${profile}」。主人没点名用哪台浏览器时先用这台。${LOGIN}`;
export const GOOGLE_REFUSED = 'Google 不让在这里登录，别再试。停下来告诉主人：改用「你的 Chrome」，或给「元的浏览器」选登录过的 Profile。';
export const UPLOAD = '先点网页上的上传按钮，等文件选择框打开了再用它传，paths 写绝对路径；不带 paths 是关掉选择框。';
/** 同一家连着几个账号时说一次：第一个工具的说明里，和每轮的外部工具清单末尾。 */
export const CHOOSE = '同一家连着几个账号：照主人的话和上下文选，分不清就先问他用哪个。';
