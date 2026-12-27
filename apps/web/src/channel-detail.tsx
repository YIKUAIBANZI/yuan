import { useEffect, useRef, useState } from 'react';
import type { ChannelView, SettingsError } from '@yuan/shared';
import { ChannelGlyph } from './channel-mark.tsx';
import { channelWord, groupCode } from './channel-text.ts';
import { useCopied } from './copied.ts';
import { Icon } from './icon.tsx';
import { KeyForm } from './key-form.tsx';
import { part, reloadForNewBuild } from './later.tsx';
import { UNCONFIRMED } from './settings/use-settings.ts';

type Read = (path: string, init?: RequestInit) => Promise<Response>;
const qr = part(() => import('qrcode'));

/** 渠道的动作都是 POST，返回新的渠道视图；SSE 的 channel.updated 也会推，这里先合并让界面立刻动。 */
export async function channelAction(read: Read, id: string, action: 'disconnect' | 'reconnect' | 'login'): Promise<ChannelView | null> {
  // 断网和被拒一样回 null：按钮放开，状态等 SSE 推。
  const response = await read(`/api/channels/${id}/${action}`, { method: 'POST' }).catch(() => null);
  return response?.ok ? await response.json() as ChannelView : null;
}

/** 渠道详情：没配好的摊开输入框（靠扫码的给「扫码登录」），等绑定给 6 位码，等扫码给二维码，已连接给主人账号和断开。 */
export function ChannelDetail({ channel, read, merge, onBack }: { channel: ChannelView; read: Read; merge: (view: ChannelView) => void; onBack: () => void }) {
  const word = channelWord(channel.state);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const act = async (action: 'disconnect' | 'reconnect' | 'login') => {
    setBusy(true);
    const view = await channelAction(read, channel.id, action);
    if (view) merge(view);
    setBusy(false);
    setConfirming(false);
  };
  const reconnecting = busy || channel.state === 'connecting';
  const down = channel.state === 'disconnected' || channel.state === 'connecting';
  return <section className="thread channel-detail" aria-label={`${channel.label}详情`} data-channel={channel.id} data-state={channel.state}>
    <header className="thread-head">
      <button type="button" className="icon-btn" aria-label="返回" title="返回" onClick={onBack}><Icon name="back" /></button>
      <div className="thread-heading">
        <h2 className="thread-title"><ChannelGlyph id={channel.id} size={14} /><span className="thread-title-text">{channel.label}</span></h2>
        <p className="thread-sub" data-tone={word.tone === 'warn' ? 'warn' : undefined} aria-label="渠道状态">{word.status}</p>
      </div>
    </header>
    <div className="ch-detail">
      {channel.state === 'needs_binding' && <Binding channel={channel} />}
      {channel.state === 'needs_scan' && <Scan channel={channel} busy={busy} onRefresh={() => void act('login')} />}
      {(channel.state === 'connected' || down) && channel.owner && <dl className="info"><div className="info-row"><dt>主人</dt><dd><span className="mono" aria-label="主人账号">{channel.owner}</span></dd></div></dl>}
      {channel.error && channel.state !== 'connected' && <p className="ch-error" role="alert">{channel.error}</p>}
      {channel.state === 'connected' && (confirming
        ? <p className="confirm-inline" role="group" aria-label="确认断开">断开{channel.label}？
          <button type="button" className="link-btn link-danger" disabled={busy} onClick={() => void act('disconnect')}>断开</button>
          <button type="button" className="link-btn" onClick={() => setConfirming(false)}>取消</button></p>
        : <button type="button" className="btn btn-danger" onClick={() => setConfirming(true)}>断开</button>)}
      {down && <button type="button" className="btn btn-primary" disabled={reconnecting} onClick={() => void act('reconnect')}>{reconnecting ? '连接中' : '重新连接'}</button>}
      {channel.login && <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void act('login')}>扫码登录</button>}
      {channel.fields && <Keys key={channel.setup ? 'setup' : 'swap'} channel={channel} fields={channel.fields} read={read} />}
    </div>
  </section>;
}

/** 填密钥。没配好就摊开着；配好了的收成「换一个」，点开是同一组输入框。 */
function Keys({ channel, fields, read }: { channel: ChannelView; fields: NonNullable<ChannelView['fields']>; read: Read }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [why, setWhy] = useState<string | null>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const close = () => { setOpen(false); setWhy(null); toggle.current?.focus(); };
  const save = async (values: Record<string, string>) => {
    setBusy(true); setWhy(null);
    const r = await read(`/api/channels/${channel.id}/secrets`, { method: 'PUT', body: JSON.stringify({ values }) }).catch(() => null);
    setWhy(r === null ? UNCONFIRMED : r.ok ? null : (await r.json() as SettingsError).error);
    setBusy(false);
    // 回来的视图不合并：core 换上新密钥时已经推过「在连」，等绑定的码可能也推到了，合并会盖回旧的。
    if (r?.ok) setOpen(false);
  };
  return <>
    {(channel.setup || open) && <KeyForm name={channel.label} fields={fields.map(f => ({ ...f, secret: true }))} url={channel.url} busy={busy}
      onSubmit={values => void save(values)} onClose={channel.setup ? undefined : close} />}
    {why && <p className="ch-error" role="alert">{why}</p>}
    {!channel.setup && <button ref={toggle} type="button" className="link-btn" aria-expanded={open} onClick={open ? close : () => setOpen(true)}>{open ? '取消' : '换一个'}</button>}
  </>;
}

function Binding({ channel }: { channel: ChannelView }) {
  const [copied, copy] = useCopied();
  const code = channel.bind_code ?? '';
  const [a, b] = groupCode(code);
  return <>
    <p className="ch-code" aria-label="绑定码"><span>{a}</span><span>{b}</span></p>
    <p className="ch-sentence">用你自己的 {channel.label} 号，把这 6 位码发给机器人。</p>
    <button type="button" className="btn" onClick={() => copy(code)}><Icon name={copied ? 'check' : 'copy'} />{copied ? '复制了' : '复制'}</button>
  </>;
}

// 扫码那一步各家的说法不一样。
const SCAN_HOW: Partial<Record<ChannelView['id'], string>> = { weixin: '用微信扫一扫。', whatsapp: 'WhatsApp → 已关联的设备 → 关联设备，扫这个码。' };

function Scan({ channel, busy, onRefresh }: { channel: ChannelView; busy: boolean; onRefresh: () => void }) {
  const [svg, setSvg] = useState('');
  const text = channel.qr;
  useEffect(() => {
    if (!text) return;
    let live = true;
    void qr.get().then(async m => { const s = await m.default.toString(text, { type: 'svg', margin: 0, color: { dark: '#000000', light: '#0000' } }); if (live) setSvg(s); }, reloadForNewBuild);
    return () => { live = false; };
  }, [text]);
  const expired = !text;
  return <>
    <div className="ch-qr" role="img" aria-label="登录二维码" data-expired={expired}>
      <div className="ch-qr-art" dangerouslySetInnerHTML={{ __html: svg }} />
      {expired && <button type="button" className="btn" disabled={busy} onClick={onRefresh}>刷新</button>}
    </div>
    <p className="ch-sentence">{expired ? '二维码已过期。' : SCAN_HOW[channel.id]}</p>
  </>;
}

/** 一条终端命令，整条都是复制按钮。 */
export function Cmd({ text }: { text: string }) {
  const [copied, copy] = useCopied();
  return <button type="button" className="cmd" title="复制" aria-label={`复制 ${text}`} data-copied={copied ? '' : undefined} onClick={() => copy(text)}>
    <code>{text}</code><span className="cmd-mark"><Icon name={copied ? 'check' : 'copy'} /></span>
  </button>;
}
