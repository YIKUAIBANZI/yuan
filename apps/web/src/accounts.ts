// 同一家服务登录了几个账号时，每个账号各是一台，名字都一样：这里管怎么把它们叫清楚。
import type { McpServerView } from '@yuan/shared';

/** 同一家的别的账号。 */
export const siblings = (server: McpServerView, all: McpServerView[]) => all.filter(s => s.label === server.label && s.name !== server.name);

/** 同一家的几个账号挨着排，别的先后不动。 */
export const together = (all: McpServerView[]): McpServerView[] => {
  const seat = (s: McpServerView) => all.findIndex(v => v.label === s.label);
  return all.toSorted((a, b) => seat(a) - seat(b));
};

/** 登录的是谁：邮箱；对方没告诉我们、又不止一个账号的，按服务名末尾的号叫「账号 2」。只有一个又不知道是谁的没有。 */
export const accountOf = (server: McpServerView, all: McpServerView[]): string | undefined =>
  server.account ?? (siblings(server, all).length > 0 ? `账号 ${/-(\d+)$/.exec(server.name)?.[1] ?? 1}` : undefined);

/** 一句话里提到它：同名的不止一台才带上账号。 */
export const calledOf = (server: McpServerView, all: McpServerView[]): string =>
  siblings(server, all).length > 0 ? `${server.label}（${accountOf(server, all)}）` : server.label;

/** 挑出来的这几台叫什么：一家的几个账号都在，只说一次这家的名字；只有其中几个，才说是哪个账号。 */
export const calledAll = (picked: McpServerView[], all: McpServerView[]): string =>
  [...new Set(picked.map(s => siblings(s, all).every(v => picked.includes(v)) ? s.label : calledOf(s, all)))].join('、');
