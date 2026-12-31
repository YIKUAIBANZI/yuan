import { bubbles } from '@yuan/shared/bubbles';
import { Markdown } from './markdown.tsx';

/** 元的一条回复：横线隔开的几件事画成上下几个气泡，像连发了几条；只有一件事时就是原来那一个。 */
export function BubbleText({ text, fresh, tagged = false }: { text: string; fresh?: readonly number[]; tagged?: boolean }) {
  const split = bubbles(text);
  const mark = tagged ? '' : undefined;
  if (split.length > 1) return <div className="msg-bubbles" data-message-text={mark}>
    {split.map((b, n) => <div key={n} className="msg-text"><Markdown reply text={b.text} fresh={fresh && within(fresh, b.at, b.at + b.text.length)} /></div>)}
  </div>;
  // 一段但首尾挂着横线：横线不画。
  const one = split[0];
  const body = one && one.text !== text.trim() ? one : null;
  return <div className="msg-text" data-message-text={mark}>
    <Markdown reply text={body ? body.text : text} fresh={body && fresh ? within(fresh, body.at, body.at + body.text.length) : fresh} />
  </div>;
}

// fresh 记的是整段原文里的位置；换成这一段里的，压在段头之前、还没落定的那一片从段头算起。
function within(fresh: readonly number[], from: number, to: number): number[] {
  return fresh.filter((p, n) => p < to && (fresh[n + 1] ?? Infinity) > from).map(p => Math.max(0, p - from));
}
