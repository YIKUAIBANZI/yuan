import { useCopied } from './copied.ts';
import { Icon } from './icon.tsx';

/** 一条终端命令，整条都是复制按钮。 */
export function Cmd({ text }: { text: string }) {
  const [copied, copy] = useCopied();
  return <button type="button" className="cmd" title="复制" aria-label={`复制 ${text}`} data-copied={copied ? '' : undefined} onClick={() => copy(text)}>
    <code>{text}</code><span className="cmd-mark"><Icon name={copied ? 'check' : 'copy'} /></span>
  </button>;
}
