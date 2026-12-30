// 连接器列表和它推进来的页共用的几样：名字下面那一行说什么、要主人动手的那一下、去登录的按钮、「自定义」那一页的页名。
import { useRef } from 'react';
import type { ReactNode } from 'react';
import type { McpAddResponse, McpServerView } from '@yuan/shared';
import { Icon } from '../icon.tsx';

/** 「自定义」那一页带着的草稿：从别处带过来的链接，已经知道缺访问令牌；failed 是一次贴了几台、其中没加上的。 */
export type Draft = { text?: string; name?: string; token?: true; failed?: McpAddResponse['failed'] };
// 服务名里没有冒号，不会和哪一家撞上。
const CUSTOM = ':custom ';
export const customPage = (draft: Draft = {}): string => CUSTOM + JSON.stringify(draft);
export const draftOf = (page: string): Draft | null => page.startsWith(CUSTOM) ? JSON.parse(page.slice(CUSTOM.length)) as Draft : null;

/** 名字下面那一行：正常时说有几个工具，不正常时说怎么了。why 是上一次没连成的原因；连着的时候它不算数。 */
export function lineOf(server: McpServerView, busy: boolean, why: string | null): { text: string; warn?: true } {
  if (busy) return { text: '连接中' };
  if (server.state === 'on') return server.tools.length > 0
    ? { text: `${server.tools.filter(t => t.mode !== 'off').length} 个工具${server.denied ? `，${server.denied} 个未授权` : ''}` } : { text: '没有可用的工具', warn: true };
  if (server.pending) return { text: '等待登录' };
  if (why !== null) return { text: why, warn: true };
  return server.state === 'off' ? { text: '已停用' } : { text: server.state === 'auth' ? '需要登录' : '无法连接', warn: true };
}

/** 要主人动手的那一下叫什么，没有就是不用动手。正在重连时原来那颗按钮留在原处转圈，不闪没。 */
export function useFix(server: McpServerView): string | null {
  const fix = server.state === 'auth' ? '登录' : server.state === 'failed' ? '重试' : null;
  const shown = useRef(fix);
  if (server.state !== 'connecting') shown.current = fix;
  return shown.current;
}

/** 去登录：平时是按钮；登录页被浏览器拦下时换成一条链接，点它一定打得开。 */
export function LoginButton({ url, busy, label, primary, onClick, children }: { url: string | undefined; busy: boolean; label?: string; primary?: boolean; onClick: () => void; children: ReactNode }) {
  const look = primary ? 'btn btn-primary btn-pill' : 'btn btn-soft entry-act';
  return url ? <a className={look} href={url} target="_blank" rel="noopener noreferrer" aria-label={label}>打开登录页<Icon name="external" /></a>
    : <button type="button" className={look} disabled={busy} aria-label={label} onClick={onClick}>{busy && <i className="spin-ring" aria-hidden="true" />}{children}</button>;
}
