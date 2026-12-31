import type { ReactNode } from 'react';

export type IconName = 'pause' | 'play' | 'swap' | 'pin' | 'unpin' | 'remove' | 'calendar' | 'tag' | 'minus' | 'back' | 'terminal' | 'close' | 'stop' | 'send' | 'list' | 'bell' | 'bellOff' | 'check' | 'ring' | 'dot' | 'cross' | 'chevron' | 'file' | 'image' | 'video' | 'blank' | 'folder' | 'copy' | 'bullets' | 'numbers' | 'tasks' | 'clock' | 'settings' | 'sidebar' | 'thumbUp' | 'thumbDown' | 'plus' | 'mic' | 'eye' | 'eyeOff' | 'grip' | 'search' | 'more' | 'usage' | 'models' | 'runtime' | 'connectors' | 'globe' | 'skills' | 'access' | 'channels' | 'lock' | 'wrench' | 'pencil' | 'bulb' | 'refresh' | 'external' | 'star' | 'starOn' | 'expand' | 'shrink' | 'quote' | 'archive' | 'branch' | 'computer' | 'smile' | 'reply' | 'mail' | 'heart' | 'book' | 'layers' | 'badge' | 'hand' | 'ban' | 'drop' | 'key' | 'puzzle';
const ICONS: Record<IconName, ReactNode> = {
  // 任务菜单：暂停、继续、换工人、置顶、移除。
  pause: <path d="M5.8 3.8v8.4M10.2 3.8v8.4" strokeWidth="2" />,
  play: <path d="M5.2 3.6v8.8a.5.5 0 0 0 .77.42l6.7-4.4a.5.5 0 0 0 0-.84l-6.7-4.4a.5.5 0 0 0-.77.42z" fill="currentColor" stroke="none" />,
  swap: <path d="M3 5.6h9.2M9.8 3.1l2.5 2.5-2.5 2.5M13 10.4H3.8M6.2 7.9l-2.5 2.5 2.5 2.5" />,
  pin: <path d="M6 2.6h4M6.6 2.6v3.6L4.4 8.6v1h7.2v-1L9.4 6.2V2.6M8 9.6v4" />,
  unpin: <path d="M6 2.6h4M6.6 2.6v3.6L4.4 8.6v1h7.2v-1L9.4 6.2V2.6M8 9.6v4M2.6 2.6l10.8 10.8" />,
  remove: <><circle cx="8" cy="8" r="5.6" /><path d="M5.6 8h4.8" /></>,
  calendar: <><rect x="2.4" y="3.4" width="11.2" height="10" rx="2.2" /><path d="M2.4 6.6h11.2M5.4 2.2v2.2M10.6 2.2v2.2" /></>,
  tag: <><path d="M2.8 3.6v4l5.8 5.8 4.8-4.8-5.8-5.8H3.6a.8.8 0 0 0-.8.8z" /><circle cx="5.6" cy="5.6" r=".9" fill="currentColor" stroke="none" /></>,
  minus: <path d="M3.2 8h9.6" />,
  terminal: <><rect x="2" y="3" width="12" height="10" rx="2.2" /><path d="m5 6.4 1.9 1.6L5 9.6M8.6 9.8h2.6" /></>,
  back: <path d="M10 3.5 5.5 8l4.5 4.5" />,
  close: <path d="M4 4l8 8M12 4l-8 8" />,
  stop: <rect x="4.5" y="4.5" width="7" height="7" rx="1.5" fill="currentColor" stroke="none" />,
  send: <path d="M8 13V3.5M4 7.2 8 3.2l4 4" />,
  list: <><rect x="2.5" y="3" width="11" height="10" rx="2.2" /><path d="M9.5 3v10" /></>,
  bell: <path d="M4.2 11V7.4a3.8 3.8 0 0 1 7.6 0V11l1 1.2H3.2zM6.6 13.6a1.5 1.5 0 0 0 2.8 0" />,
  bellOff: <path d="M4.2 11V7.4c0-.5.1-1 .3-1.5M6.2 4.1A3.8 3.8 0 0 1 11.8 7.4V10M12.2 12.2H3.2l1-1.2M6.6 13.6a1.5 1.5 0 0 0 2.8 0M2.5 2.5l11 11" />,
  check: <path d="M3.5 8.4 6.5 11.2 12.5 4.8" />,
  ring: <circle cx="8" cy="8" r="4.6" />,
  dot: <circle cx="8" cy="8" r="3.4" fill="currentColor" stroke="none" />,
  cross: <path d="M5 5l6 6M11 5l-6 6" />,
  chevron: <path d="M6 3.5 10.5 8 6 12.5" />,
  image: <><rect x="2.5" y="3" width="11" height="10" rx="2" /><circle cx="6" cy="6.6" r="1.1" /><path d="M3 11.5 6.6 8.6l2.2 1.8 1.8-1.5 2.6 2.3" /></>,
  video: <><rect x="2" y="3.2" width="12" height="9.6" rx="2.2" /><path d="M6.7 6v4a.4.4 0 0 0 .61.34l3.2-2a.4.4 0 0 0 0-.68l-3.2-2A.4.4 0 0 0 6.7 6z" fill="currentColor" stroke="none" /></>,
  blank: <><path d="M4 2.5h5l3 3v8H4z" /><path d="M9 2.5v3h3" /></>,
  folder: <path d="M2.5 5.2V12a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1V6.2a1 1 0 0 0-1-1H8L6.6 3.6H3.5a1 1 0 0 0-1 1z" />,
  copy: <><rect x="5.5" y="5.5" width="7.5" height="7.5" rx="1.6" /><path d="M10.5 5.5V4.1A1.1 1.1 0 0 0 9.4 3H4.1A1.1 1.1 0 0 0 3 4.1v5.3a1.1 1.1 0 0 0 1.1 1.1h1.4" /></>,
  tasks: <path d="m2 4 1 1 1.7-1.7M2 8.2l1 1 1.7-1.7M2 12.4l1 1 1.7-1.7M7.3 4.3H14M7.3 8.5H14M7.3 12.7H14" />,
  clock: <><circle cx="8" cy="8" r="6" /><path d="M8 4.7V8l2 1.3" /></>,
  settings: <><path d="M2.5 5h6M12 5h1.5M2.5 11h1.5M7.5 11h6" /><circle cx="10.2" cy="5" r="1.7" /><circle cx="5.8" cy="11" r="1.7" /></>,
  sidebar: <><rect x="2" y="2.7" width="12" height="10.6" rx="2" /><path d="M6 2.7v10.6" /></>,
  thumbUp: <path d="M5.5 7.2v5.6M5.5 7.2 8 2.8c.9 0 1.6.7 1.6 1.6v2.2h2.5a1.2 1.2 0 0 1 1.2 1.5l-.9 3.8a1.2 1.2 0 0 1-1.2.9H3.4a.9.9 0 0 1-.9-.9V8.1a.9.9 0 0 1 .9-.9z" />,
  thumbDown: <g transform="rotate(180 8 8)"><path d="M5.5 7.2v5.6M5.5 7.2 8 2.8c.9 0 1.6.7 1.6 1.6v2.2h2.5a1.2 1.2 0 0 1 1.2 1.5l-.9 3.8a1.2 1.2 0 0 1-1.2.9H3.4a.9.9 0 0 1-.9-.9V8.1a.9.9 0 0 1 .9-.9z" /></g>,
  plus: <path d="M8 3.2v9.6M3.2 8h9.6" />,
  mic: <><rect x="5.8" y="1.8" width="4.4" height="7.8" rx="2.2" /><path d="M3.6 7.6a4.4 4.4 0 0 0 8.8 0M8 12v2.2" /></>,
  grip: <g fill="currentColor" stroke="none"><circle cx="6" cy="4.5" r="1.1" /><circle cx="10" cy="4.5" r="1.1" /><circle cx="6" cy="8" r="1.1" /><circle cx="10" cy="8" r="1.1" /><circle cx="6" cy="11.5" r="1.1" /><circle cx="10" cy="11.5" r="1.1" /></g>,
  eye: <><path d="M1.8 8S4.2 3.8 8 3.8 14.2 8 14.2 8 11.8 12.2 8 12.2 1.8 8 1.8 8z" /><circle cx="8" cy="8" r="1.9" /></>,
  eyeOff: <><path d="M6.4 4a5.6 5.6 0 0 1 1.6-.2c3.8 0 6.2 4.2 6.2 4.2a10.6 10.6 0 0 1-1.7 2.2M10.3 11.6A5.4 5.4 0 0 1 8 12.2C4.2 12.2 1.8 8 1.8 8a10.5 10.5 0 0 1 2.4-2.8M2.5 2.5l11 11" /></>,
  search: <><circle cx="7" cy="7" r="4.3" /><path d="m10.2 10.2 3.3 3.3" /></>,
  more: <g fill="currentColor" stroke="none"><circle cx="3.6" cy="8" r="1.2" /><circle cx="8" cy="8" r="1.2" /><circle cx="12.4" cy="8" r="1.2" /></g>,
  file: <><path d="M4 2.5h5l3 3v8H4z" /><path d="M9 2.5v3h3M6.2 9h3.6M6.2 11.2h3.6" /></>,
  // 设置大卡左栏：一个分区一枚。
  usage: <path d="M3 13.5V9.5M6.3 13.5V4.5M9.7 13.5V7M13 13.5V2.5" />,
  models: <><rect x="4" y="4" width="8" height="8" rx="2" /><path d="M6.5 1.8V4M9.5 1.8V4M6.5 12v2.2M9.5 12v2.2M1.8 6.5H4M1.8 9.5H4M12 6.5h2.2M12 9.5h2.2" /></>,
  runtime: <path d="M1.8 8.4h2.6l1.6-4 3 8 1.8-4.6h3.4" />,
  connectors: <path d="M6.6 9.4 9.4 6.6M7.4 4.6l1-1a2.6 2.6 0 0 1 3.7 3.7l-1 1M8.6 11.4l-1 1a2.6 2.6 0 0 1-3.7-3.7l1-1" />,
  globe: <><circle cx="8" cy="8" r="5.5" /><path d="M2.5 8h11M8 2.5c1.5 1.5 2.3 3.4 2.3 5.5S9.5 12 8 13.5C6.5 12 5.7 10.1 5.7 8S6.5 4 8 2.5" /></>,
  computer: <><rect x="2" y="2.8" width="12" height="8.4" rx="1.6" /><path d="M5.8 13.6h4.4M8 11.2v2.4" /></>,
  skills: <path d="M8 2.2l1.6 3.6 3.9.4-2.9 2.6.8 3.8L8 10.7l-3.4 1.9.8-3.8-2.9-2.6 3.9-.4z" />,
  access: <path d="M8 2 3 3.8v4c0 3 2.2 5.1 5 6.2 2.8-1.1 5-3.2 5-6.2v-4z" />,
  channels: <path d="M4.4 11a1.6 1.6 0 0 1-1.6-1.6V4.2a1.6 1.6 0 0 1 1.6-1.6h7.2a1.6 1.6 0 0 1 1.6 1.6v5.2a1.6 1.6 0 0 1-1.6 1.6H7.4l-3 2.4z" />,
  lock: <><rect x="3.5" y="7" width="9" height="6.5" rx="1.6" /><path d="M5.5 7V5.2a2.5 2.5 0 0 1 5 0V7" /></>,
  // 对话头的状态小字：干活、写东西。
  wrench: <path d="M11.6 2.5 9.6 4.5l.4 1.5 1.5.4 2-2a3.3 3.3 0 0 1-4.3 4.1l-4.5 4.5a1.45 1.45 0 0 1-2.05-2.05L7.1 6.5a3.3 3.3 0 0 1 4.5-4z" />,
  pencil: <path d="M2.8 13.2l.7-3 7.2-7.2a1.6 1.6 0 0 1 2.3 2.3l-7.2 7.2zM9.6 4.1l2.3 2.3" />,
  // 任务面板：等你回话的卡。
  bulb: <path d="M6 11.6v-.9c0-.6-.4-1-.8-1.4a4 4 0 1 1 5.6 0c-.4.4-.8.8-.8 1.4v.9zM6.4 13.8h3.2" />,
  // 设置 → 模型：重新检查、登记处的网站、常用的型号。
  refresh: <path d="M13 8a5 5 0 1 1-1.5-3.6M13 2.8v2.8h-2.8" />,
  external: <path d="M9.5 2.8h3.7v3.7M13.2 2.8 7.6 8.4M11.8 9.6v2.6a1 1 0 0 1-1 1H3.8a1 1 0 0 1-1-1V5.2a1 1 0 0 1 1-1h2.6" />,
  star: <path d="M8 2.2l1.6 3.6 3.9.4-2.9 2.6.8 3.8L8 10.7l-3.4 1.9.8-3.8-2.9-2.6 3.9-.4z" />,
  starOn: <path d="M8 2.2l1.6 3.6 3.9.4-2.9 2.6.8 3.8L8 10.7l-3.4 1.9.8-3.8-2.9-2.6 3.9-.4z" fill="currentColor" />,
  // 文件预览：放大、缩小，选中的字加到对话。
  expand: <path d="M9.5 2.5h4v4M13.5 2.5 9.2 6.8M6.5 13.5h-4v-4M2.5 13.5l4.3-4.3" />,
  shrink: <path d="M13.5 2.5 9.2 6.8M9.2 3.3v3.5h3.5M2.5 13.5l4.3-4.3M6.8 12.7V9.2H3.3" />,
  bullets: <><path d="M6 4h7.5M6 8h7.5M6 12h7.5" /><g fill="currentColor" stroke="none"><circle cx="3" cy="4" r="1" /><circle cx="3" cy="8" r="1" /><circle cx="3" cy="12" r="1" /></g></>,
  numbers: <><path d="M7 4h6.5M7 8h6.5M7 12h6.5" /><path strokeWidth="1.1" d="m2.4 3.1 1-.6v3.2M2.3 10.6c.2-.9 1.9-.9 1.9.1 0 .8-1.9 1.3-1.9 2.4h2" /></>,
  quote: <path d="M3 4v8M6 4.5h7M6 8h7M6 11.5h4.5" />,
  // 旁聊：从上面那条拐出来的一条线。
  branch: <path d="M4.5 3v5a3 3 0 0 0 3 3h4M9.5 8.5 12 11l-2.5 2.5" />,
  // 设置 → 归档，文件的归档：收纳盒。
  archive: <><rect x="2" y="2.8" width="12" height="3.4" rx="1" /><path d="M3.2 6.2v6a1.2 1.2 0 0 0 1.2 1.2h7.2a1.2 1.2 0 0 0 1.2-1.2v-6M6.5 9h3" /></>,
  // 消息上的回应、回复。
  smile: <><circle cx="8" cy="8" r="5.6" /><path d="M5.8 9.6a2.8 2.8 0 0 0 4.4 0" /><g fill="currentColor" stroke="none"><circle cx="6.1" cy="6.6" r=".8" /><circle cx="9.9" cy="6.6" r=".8" /></g></>,
  reply: <path d="M6.5 4 3 7.5 6.5 11M3.5 7.5h5.7a3.8 3.8 0 0 1 3.8 3.8v.7" />,
  // 记忆 → 读来的：邮箱那一路。
  mail: <><rect x="2" y="3.5" width="12" height="9" rx="1.8" /><path d="m2.8 4.8 5.2 3.9 5.2-3.9" /></>,
  // 资料页的卡：人设、规矩、记忆、岗位说明。
  heart: <path d="M8 13.2S2.6 10.2 2.6 6.5A2.9 2.9 0 0 1 8 5a2.9 2.9 0 0 1 5.4 1.5C13.4 10.2 8 13.2 8 13.2z" />,
  book: <path d="M8 4.4C6.8 3.4 5 3 2.6 3v9.2c2.4 0 4.2.4 5.4 1.4 1.2-1 3-1.4 5.4-1.4V3C11 3 9.2 3.4 8 4.4zM8 4.4v9.2" />,
  layers: <path d="M8 2.4 2.4 5.4 8 8.4l5.6-3zM2.4 8.2 8 11.2l5.6-3M2.4 11 8 14l5.6-3" />,
  // 连接器：每次询问、禁用；拖文件进来的那一格；要填的密钥。
  hand: <path d="M5.4 8.6V3.9a.95.95 0 0 1 1.9 0V7.2M7.3 7.2V2.9a.95.95 0 0 1 1.9 0V7.2M9.2 7.4V3.8a.95.95 0 0 1 1.9 0v4.4M11.1 7.6V5.7a.95.95 0 0 1 1.9 0v4a4.2 4.2 0 0 1-4.2 4.1c-1.8 0-2.9-.6-3.8-2L3 8.9a1 1 0 0 1 1.6-1.1l.8.9" />,
  ban: <><circle cx="8" cy="8" r="5.6" /><path d="m4.1 4.1 7.8 7.8" /></>,
  drop: <path d="M8 2.6v6.6M5.2 6.6 8 9.4l2.8-2.8M2.8 10.4v1.5a1.5 1.5 0 0 0 1.5 1.5h7.4a1.5 1.5 0 0 0 1.5-1.5v-1.5" />,
  key: <><circle cx="5.3" cy="10.7" r="2.7" /><path d="m7.3 8.7 5.5-5.5M10.4 5.6l1.8 1.8" /></>,
  // 浏览器扩展。
  puzzle: <path d="M6.2 4.2a1.55 1.55 0 1 1 3 0h2.1a1 1 0 0 1 1 1v2.1a1.55 1.55 0 1 1 0 3v2.2a1 1 0 0 1-1 1H4.1a1 1 0 0 1-1-1v-2.2a1.55 1.55 0 1 0 0-3V5.2a1 1 0 0 1 1-1z" />,
  badge: <><rect x="2.8" y="3.4" width="10.4" height="10" rx="2" /><path d="M6.4 3.4V2.2h3.2v1.2M5.4 11.2a2.7 2.7 0 0 1 5.2 0" /><circle cx="8" cy="7.4" r="1.4" /></>,
};
export function Icon({ name }: { name: IconName }) {
  return <svg className="icon" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">{ICONS[name]}</svg>;
}
