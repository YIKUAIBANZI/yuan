import { WINDOWS } from './device.ts';

/** 看板的快捷键全在这里，写成按键上印的样子：提示里显示的和按下去认的是同一份。conv 后面跟 1…9，左栏第几条。
 *  Windows 上避开浏览器留着自己用的（Ctrl+N、Ctrl+Shift+N 网页接不到，Ctrl+1…9 换标签页）和切输入法的 Alt+Shift。 */
export const KEYS = WINDOWS
  ? { search: 'Ctrl+K', side: 'Alt+N', newConversation: 'Ctrl+Shift+O', settings: 'Ctrl+,', workspace: 'Ctrl+\\', sidebar: 'Ctrl+Shift+\\', conv: 'Alt+', bold: 'Ctrl+B', italic: 'Ctrl+I' }
  : { search: '⌘K', side: '⌘N', newConversation: '⇧⌘N', settings: '⌘,', workspace: '⌘\\', sidebar: '⌃⌘S', conv: '⌘', bold: '⌘B', italic: '⌘I' };

type Press = Pick<KeyboardEvent, 'key' | 'code' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>;

/** 按下的这一下写成 KEYS 那种样子。 */
export function pressed(event: Press): string {
  const key = event.key.toUpperCase();
  if (WINDOWS) {
    // 按着 Shift 时 \ 报成 |；Alt 加小键盘的数字是在敲字符编码，不算。
    const face = event.code === 'Backslash' ? '\\' : event.code.startsWith('Numpad') ? event.code : key;
    return [event.ctrlKey && 'Ctrl', event.altKey && 'Alt', event.shiftKey && 'Shift', face].filter(Boolean).join('+');
  }
  // Mac 上 ⌃ 也当 ⌘ 用；两个一起按的只认 ⌃⌘S，别的还是当 ⌘。
  const both = event.metaKey && event.ctrlKey && key === 'S';
  return `${both ? '⌃' : ''}${event.altKey ? '⌥' : ''}${event.shiftKey ? '⇧' : ''}${event.metaKey || event.ctrlKey ? '⌘' : ''}${key}`;
}

/** 随记里存下的那一下回车带的键：Mac 是 ⌘，Windows 是 Ctrl。 */
export const saveKey = (event: Pick<KeyboardEvent, 'metaKey' | 'ctrlKey'>) => WINDOWS ? event.ctrlKey : event.metaKey;
