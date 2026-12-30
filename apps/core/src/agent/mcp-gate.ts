// 外部工具哪些要主人点头：按名字猜「往外发 / 花钱」，猜漏的由主人在 mcp.yaml 的 ask 里点名补上。
// 浏览器这类工具名字说明不了动作，再看这次动的页面元素；认的是 Playwright MCP 的形状（参数 element、target（老版本叫 ref），
// 快照行形如 `- button "发送" [ref=e12]`）。按字面判而不交给模型，是因为往外发和花钱是地板。
export type GateCategory = 'external_send' | 'spend';

const READ = new Set(['get', 'list', 'search', 'read', 'fetch', 'find', 'query', 'view', 'show', 'describe', 'count', 'check']);
const SPEND = new Set(['pay', 'purchase', 'buy', 'order', 'checkout', 'charge', 'transfer', 'subscribe', 'donate', 'refund']);
const SEND = new Set(['send', 'post', 'publish', 'reply', 'comment', 'tweet', 'share', 'invite', 'forward', 'submit', 'notify', 'broadcast', 'deploy', 'release', 'merge', 'push']);

// 名词说明不了在做什么（createPosts 是发，payments_list 是看），名字里一个读动词都没有才算。payment 不进 SPEND：那个还拿去判网页上的字，「付款记录」会多问。
// retrieve 只在判名词时算读动词：放进 READ，原来要问的 retrieve_order 就不问了。
const VERB_OF = new Map([['invitation', 'invite'], ['submission', 'submit'], ['publication', 'publish'], ['notification', 'notify'], ['subscription', 'subscribe'], ['donation', 'donate'], ['deployment', 'deploy']]);
function single(w: string): string {
  const one = w.replace(/ies$/, 'y').replace(/(sh|ch|ss|x)es$/, '$1').replace(/(?<!s)s$/, '');
  return VERB_OF.get(one) ?? one;
}
const spendNoun = (w: string) => SPEND.has(single(w)) || ['payment', 'payout'].includes(single(w));
const sendNoun = (w: string) => SEND.has(single(w));

const words = (name: string): string[] =>
  name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

/** 名字的第一个词是读动词：初识给读邮箱的工人挑工具用，写草稿这类不用批的也不给。 */
export const readsFirst = (name: string): boolean => READ.has(words(name)[0] ?? '');

/** 有的服务把自己的名字写在工具名最前面（notion-search）：去掉它再看第一个词。 */
export function readsAfter(server: string, name: string): boolean {
  const w = words(name), own = words(server);
  return READ.has(w[own.every((x, i) => x === w[i]) ? own.length : 0] ?? '');
}

// 读动词仍可区分 get_comment 和 post_comment。第三方的提示不能替已知动作免批。
export function gateOf(tool: { name: string; readOnly: boolean; forced: boolean }): GateCategory | null {
  const w = words(tool.name);
  const sensitive = /\b(cookies?|storage|cdp|evaluate|credentials?|tokens?|secrets?|network (requests?|responses?|headers?|body)|run code|execute (script|code)|webmcp|localstorage|sessionstorage)\b/.test(w.join(' '));
  const both = w.includes('and');
  const acts = both || !READ.has(w[0] ?? '');
  const nouns = both || !w.some((x) => READ.has(x) || x === 'retrieve');
  if ((acts && w.some((x) => SPEND.has(x))) || (nouns && w.some(spendNoun))) return 'spend';
  const claimedReadWrite = tool.readOnly && w.some((x) => ['delete', 'remove', 'write', 'upload', 'execute', 'update'].includes(x));
  // 发消息不一定叫 send（createDirectMessages…、conversations_add_message、slack_schedule_message）；Zapier 接进来的应用，什么写操作都从 execute_zapier_write_action 走。
  const sends = (w.some((x) => ['create', 'add', 'schedule'].includes(x)) && w.some((x) => single(x) === 'message')) || (w.includes('execute') && w.includes('write'));
  if (tool.forced || sensitive || claimedReadWrite || sends || (acts && w.some((x) => SEND.has(x))) || (nouns && w.some(sendNoun))) return 'external_send';
  return null;
}

/** 直接在远端分支上落提交的工具：就是推送，只是不经过 git。名字和参数照 GitHub 官方 MCP；delete_file 别家也有，带 branch 的才算。 */
export const pushesCode = (tool: string, args: unknown): boolean =>
  ['push_files', 'create_or_update_file'].includes(tool) || (tool === 'delete_file' && typeof (args as { branch?: unknown } | undefined)?.branch === 'string');

// 全选、复制、粘贴、剪切、撤销、重做、查找、保存、放大：只动本机，发不出去。
const EDIT_KEYS = /^(cmd|command|control|ctrl|meta|controlormeta)\+(a|c|v|x|z|shift\+z|f|s|\+)$/;

/** 浏览器和电脑操控的动作，由元照着界面说按下去会怎样：发出去、花钱、都不会、拿不准。字面判得出的不听它的。 */
export const EFFECTS = ['send', 'spend', 'none', 'unsure'] as const;
export type Effect = (typeof EFFECTS)[number];
export const DECLARED: Partial<Record<Effect, GateCategory>> = { send: 'external_send', spend: 'spend' };
export const EFFECT_ABOUT = '照界面看，这一下按下去会怎样：会花钱是 spend；会发给别人、公开发布、正式交上去（报名、投递、交表）、删掉账号里的东西是 send；'
  + '搜索、开网址、翻页、展开、筛选、跟网页里的 AI 说话、画图、选中、切换、开菜单、新建这类是 none；像是会发出去或花钱、又定不了的才是 unsure。除了 none 都会先问主人，如实填';

export function actionFloor(action: { label?: string; combo?: string; submit?: boolean; upload?: boolean; effect?: Effect }): GateCategory | null {
  const risk = gateOfTarget(action.label ?? '');
  if (risk) return risk;
  const combo = action.combo === ' ' ? 'space' : action.combo?.toLowerCase().trim() ?? '';
  if (action.upload) return 'external_send';
  // 回车可能是搜索也可能是发送；空格会按下焦点上的按钮，说得出按的是什么就按字面判；别的组合键在有的应用里就是发送。看不出来的，元说都不会才放行。
  const enter = action.submit || /[\r\n]/.test(action.combo ?? '') || /(^|\+)(enter|return|numpadenter)$/.test(combo);
  const unclear = enter || (/^space(bar)?$/.test(combo) ? !action.label?.trim() || /^(- )?button( ""|\s*\[|$)/.test(action.label)
    : combo.includes('+') && !EDIT_KEYS.test(combo) && combo !== '+');
  return unclear && action.effect !== 'none' ? 'external_send' : null;
}

// 中文不分词，按子串认。
const SPEND_ZH = ['付款', '支付', '下单', '购买', '结算', '充值', '转账', '打赏'];
const SEND_ZH = ['发送', '发布', '发表', '提交', '回复', '评论', '转发', '分享', '邀请'];

// 页面元素上的字：花钱词 → 'spend'，往外发词 → 'external_send'，都不是 → null。
export function gateOfTarget(text: string): GateCategory | null {
  const w = words(text);
  if (w.some((x) => SPEND.has(x)) || SPEND_ZH.some((x) => text.includes(x))) return 'spend';
  if (w.some((x) => SEND.has(x)) || SEND_ZH.some((x) => text.includes(x))) return 'external_send';
  return null;
}

// 点击、提交、上传、拖、选菜单和对话框需要接受主人原话；截图、悬停不算。
export function mayGate(tool: { name: string; gate: GateCategory | null }): boolean {
  if (tool.gate) return true;
  const w = words(tool.name);
  return ['browser_file_upload', 'browser_handle_dialog', 'drag', 'pick_menu'].includes(tool.name) || w.includes('click') || w.includes('type') || w.includes('key');
}

// 这次调用要不要主人点头：工具本身要批的照旧；否则看这次动的页面元素。
export function gateOfCall(tool: { name: string; gate: GateCategory | null }, args: unknown, snapshot: string | undefined): GateCategory | null {
  const floor = dynamicFloor(tool, args, snapshot);
  return floor === 'spend' ? floor : tool.gate ?? floor;
}

function dynamicFloor(tool: { name: string; gate: GateCategory | null }, args: unknown, snapshot: string | undefined): GateCategory | null {
  const input = (args ?? {}) as Record<string, unknown>;
  const effect = input.effect as Effect | undefined;
  if (tool.name === 'browser_file_upload') return actionFloor({ upload: Array.isArray(input.paths) && input.paths.length > 0 });
  if (tool.name === 'browser_handle_dialog') return input.accept === true
    ? actionFloor({ submit: true, effect, label: snapshot?.split('### Modal state')[1]?.split('###')[0] }) : null;
  if (tool.name === 'browser_press_key') {
    const focused = snapshot?.split('\n').find((l) => l.includes('[active]') || l.includes('[focused]'))?.trim();
    const combo = String(input.key);
    return actionFloor({ combo, label: focused, effect });
  }
  if (!mayGate(tool)) return null;
  const a = (args ?? {}) as { target?: unknown; ref?: unknown; element?: unknown; submit?: unknown };
  const ref = ['click_element', 'type_into'].includes(tool.name) ? a.ref : a.target ?? a.ref;
  const sequentialEnter = tool.name === 'browser_type' && input.slowly === true && /[\r\n]/.test(String(input.text));
  const line = typeof ref === 'string' && snapshot?.split('\n').find((l) => l.includes(`[ref=${ref}]`))?.trim();
  if (line) {
    // 搜索框提示里的「购买」、标签页上的「评论」都只是看东西。
    if (/^- (searchbox|tab) /.test(line)) return null;
    if (gateOfTarget(line) === 'spend') return 'spend';
    // 评论计数是导航。付款、发送链接仍会触发动作，未命名按钮不能按低风险放行。
    if (/^- link "评论\s*\d+"/.test(line)) return null;
    if (/^- button (?:"" )?\[ref=/.test(line)) return effect === 'none' ? null : 'external_send';
    const submit = a.submit === true || sequentialEnter;
    if (/^- (textbox|combobox) /.test(line) && !submit) return null;
    return actionFloor({ label: line, submit, effect });
  }
  // 找不到这一行时 target 可能是选择器（button:has-text("发送")），连同描述一起按字面判。
  const text = [a.element, a.target].filter((x): x is string => typeof x === 'string').join(' ');
  return actionFloor({ label: text, submit: sequentialEnter || a.submit === true, effect });
}
