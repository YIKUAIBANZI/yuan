/** 主对话的线索号（core 落盘时的默认值）；别的线索才在界面上标出来。 */
export const MAIN_THREAD = 'thr-main';

/** 使用看板本地时间；无效时间保留原值。now可注入以固定边界测试。 */
export function formatThreadTime(value: string, now = new Date()): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return value;
  const two = (n: number) => String(n).padStart(2, '0');
  const time = `${two(date.getHours())}:${two(date.getMinutes())}`;
  if (date.getFullYear() === now.getFullYear()) {
    if (date.getMonth() === now.getMonth() && date.getDate() === now.getDate()) return `今天 ${time}`;
    return `${date.getMonth() + 1}月${date.getDate()}日 ${time}`;
  }
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}
export { clockTime } from '@yuan/shared';
