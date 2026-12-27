import { useEffect, useState } from 'react';

/** 复制到剪贴板，真写进去之后 1.5 秒里 copied 为真，好让按钮变个样子。 */
export function useCopied(): [boolean, (text: string) => void] {
  // 每成一次换个戳：亮着时再复制也从头计时。
  const [stamp, setStamp] = useState(0);
  useEffect(() => {
    if (stamp === 0) return;
    const timer = window.setTimeout(() => setStamp(0), 1500);
    return () => window.clearTimeout(timer);
  }, [stamp]);
  return [stamp !== 0, text => { void navigator.clipboard.writeText(text).then(() => setStamp(s => s + 1)); }];
}
