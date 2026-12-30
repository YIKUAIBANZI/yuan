// 设置里推进来的一页共用的几块：页头、大图标和名字、要当场处理的一条、先去拿再填、换一把密钥、断开。连接器和渠道都是它们拼的。
import { useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { McpField } from '@yuan/shared';
import { Icon } from '../icon.tsx';
import { KeyForm } from '../key-form.tsx';
import { Logo } from './logo.tsx';
import { Confirm, Fold, Why } from './parts.tsx';

/** 退回去的按钮写着上一页的名字。 */
export function PushedPage({ from, label, onBack, children, ...rest }: { from: string; label?: string; onBack: () => void; children: ReactNode }) {
  return <section className="set-page" aria-label={label} {...rest}>
    <header className="set-page-head" data-drag=""><button type="button" className="set-back" aria-label={`返回${from}`} onClick={onBack}><Icon name="back" />{from}</button></header>
    <div className="set-page-body">{children}</div>
  </section>;
}

/** mark：不用服务图标的，自己给那一格。 */
export function Hero({ logo, mark, name, line, warn, children }: { logo?: string; mark?: ReactNode; name: string; line?: string; warn?: boolean; children?: ReactNode }) {
  return <div className="set-hero">
    {mark ?? <Logo src={logo} name={name} size="l" />}
    <div className="set-hero-text"><h2 className="set-hero-name">{name}</h2>{line && <p className="set-hero-line" data-warn={warn ? '' : undefined}>{line}</p>}</div>
    {children}
  </div>;
}

/** 没有图标的一页：只有标题，下面可以有一句。 */
export const PageTitle = ({ line, children }: { line?: string; children: ReactNode }) =>
  <header className="set-title"><h2 className="set-hero-name">{children}</h2>{line && <p className="set-hero-line">{line}</p>}</header>;

/** 这一家现在要主人处理的那件事：一句话，右边一颗按钮。busy：不用他动手，正在做。 */
export function Fixbar({ text, warn, busy, children }: { text: string; warn?: boolean; busy?: boolean; children?: ReactNode }) {
  return <div className="set-fixbar" data-warn={warn ? '' : undefined}><span className="set-fixbar-text">{busy && <i className="spin-ring" aria-hidden="true" />}{text}</span>{children}</div>;
}

/** 先去对方那里拿，再填进来：几步竖着排，前面标着第几步；只有一步就不标。 */
export function Steps({ link, children }: { link?: { label: string; url: string }; children: ReactNode[] }) {
  const steps = [link && <a className="btn btn-pill btn-soft" href={link.url} target="_blank" rel="noopener noreferrer">{link.label}<Icon name="external" /></a>, ...children].filter(Boolean);
  return <ol className="set-steps-list">{steps.map((step, i) => <li key={i} className="set-step">{step}</li>)}</ol>;
}

/** 换一把密钥：平时收成一行，点开才是那几格。换上了自己收起，没换上把原因摆在下面。 */
export function Swap({ name, fields, link, busy, onSubmit }: { name: string; fields: McpField[]; link?: { label: string; url: string }; busy: boolean; onSubmit: (values: Record<string, string>) => Promise<string | null> }) {
  const [open, setOpen] = useState(false);
  const [why, setWhy] = useState<string | null>(null);
  const card = useRef<HTMLDivElement>(null);
  const close = () => { setOpen(false); setWhy(null); card.current?.querySelector('button')?.focus(); };
  const submit = async (values: Record<string, string>) => { const failed = await onSubmit(values); setWhy(failed); if (failed === null) setOpen(false); };
  return <section className="set-group" aria-label="更换密钥">
    <div ref={card} className="set-card">
      <Fold label="更换密钥" open={open} onToggle={() => open ? close() : setOpen(true)} />
      {open && <div className="set-fold-body"><KeyForm name={name} fields={fields} link={link} busy={busy} go="更换" onSubmit={values => void submit(values)} onClose={close} /></div>}
    </div>
    <Why text={why} />
  </section>;
}

/** 最下面的断开（自己加进来的叫移除）：点了原地再问一句。 */
export function Disconnect({ ask, act = '断开', label = '断开连接', busy, onYes }: { ask: string; act?: string; label?: string; busy?: boolean; onYes: () => void }) {
  const [asking, setAsking] = useState(false);
  return <div className="set-page-foot">
    {asking ? <Confirm ask={ask} act={act} label={`确认${act}`} onYes={() => { setAsking(false); onYes(); }} onNo={() => setAsking(false)} />
      : <button type="button" className="btn btn-danger" disabled={busy} onClick={() => setAsking(true)}>{label}</button>}
  </div>;
}
