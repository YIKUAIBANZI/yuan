import { MAX_TEXT_LENGTH, aboutPrefix, type MessageAbout } from '@yuan/shared';

// 超了上限：字一个不丢地留在框里，说清超了多少，删到够短才发、才存。不用 maxLength，它会把贴进来的末尾悄悄截掉。

/** 超出几个字。和 core 数消息的办法一样按字算：一个表情算一个。 */
export const overText = (text: string, max: number = MAX_TEXT_LENGTH): number => text.length <= max ? 0 : Math.max(0, [...text].length - max);
/** 详情页底下跟元说的那句：发出去前面还有「关于…」，一起算。 */
export const overAbout = (kind: MessageAbout['kind'], title: string, text: string): number => overText(aboutPrefix({ kind, id: '', title }) + text);
/** core 按字符串长度数的几处（外部 AI 的信、岗位经验、活动反馈）：一个表情算两个。 */
export const overLength = (text: string, max: number): number => Math.max(0, text.length - max);

export function TooLong({ over, max = MAX_TEXT_LENGTH, className }: { over: number; max?: number; className?: string }) {
  return over > 0 && <p className={className ? `form-error ${className}` : 'form-error'} role="status">超出 {over} 字，最多 {max} 字</p>;
}
