// 元末行的 [[选项]] 是钮不是话：复制、回复引用拿到的字里都不带它。
import { expect, it, vi } from 'vitest';
import type { ReactElement, ReactNode } from 'react';
import type { ChatMessage } from '../src/chat-state.ts';

// 没有 DOM 环境：把弹层开在指定那句上，直接调组件得到元素树，在树里找按钮、调它的 onClick。
const copy = vi.fn();
let forced: unknown = null;
vi.mock('react', async importOriginal => ({ ...await importOriginal<typeof import('react')>(),
  useState: (v: unknown) => [v === null ? forced : v, () => {}], useRef: (v: unknown) => ({ current: v }), useEffect: () => {}, useLayoutEffect: () => {} }));
vi.mock('../src/copied.ts', () => ({ useCopied: () => [false, copy] }));
vi.stubGlobal('document', { getElementById: () => null });

const { MessageMenu, msgBar } = await import('../src/msg-actions.tsx');

type Props = Record<string, unknown> & { children?: ReactNode };
const nodes = (n: ReactNode, out: ReactElement<Props>[] = []): ReactElement<Props>[] => {
  if (Array.isArray(n)) n.forEach(c => nodes(c, out));
  else if (n && typeof n === 'object' && 'props' in n) { out.push(n as ReactElement<Props>); nodes((n as ReactElement<Props>).props.children, out); }
  return out;
};
const yuan: ChatMessage = { event_id: 'y1', actor: 'yuan', text: '要订吗？\n[[订]] [[先放着]]', device_seq: 1 };
const at = { left: 0, top: 0, bottom: 0 };

it('右键菜单里点复制：复制的字没有选项行', () => {
  forced = { id: 'y1', mode: 'menu', at, sel: '', panel: false };
  const tree = nodes(MessageMenu({ messages: [yuan], reactionsOf: () => [], onReact: () => {}, onReply: () => {} }));
  const item = tree.filter(e => e.props.role === 'menuitem').at(-1); // 菜单里最后一项是复制
  (item?.props.onClick as () => void)();
  expect(copy).toHaveBeenCalledExactlyOnceWith('要订吗？');
});

it('回复这句：引用的字没有选项行', () => {
  const onReply = vi.fn();
  const reply = nodes(msgBar(yuan, onReply)).find(e => e.props['aria-label'] === '回复');
  (reply?.props.onClick as () => void)();
  expect(onReply).toHaveBeenCalledWith(yuan, '要订吗？');
});
