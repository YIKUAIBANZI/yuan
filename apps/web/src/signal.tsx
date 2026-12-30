import './styles/signal.css';

/** 等主人几件、几件任务有没看过的进展。 */
export type Signals = { waiting: number; fresh: number };

/** 悬停和读屏说的那句；都没有是空串。 */
export const signalText = ({ waiting, fresh }: Signals): string => [waiting > 0 && `${waiting} 件待处理`, fresh > 0 && `${fresh} 件有新进展`].filter(Boolean).join(' · ');

/** 等你的是带数字的角标，新进展是一个小点：不看颜色也分得出。两样都有时画急的那个，悬停把两样都说出来。 */
export function Signal(signals: Signals) {
  const { waiting, fresh } = signals;
  if (waiting === 0 && fresh === 0) return null;
  const text = signalText(signals);
  return <span className="signal" data-tone={waiting > 0 ? 'warn' : undefined} role="img" aria-label={text} title={text}>{waiting > 99 ? '99+' : waiting > 0 ? waiting : null}</span>;
}
