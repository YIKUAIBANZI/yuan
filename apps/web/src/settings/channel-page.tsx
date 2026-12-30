// 设置 → 渠道 → 某一个：没配好的去拿密钥、填进来；靠扫码的从点一下、出码到连上都在同一格里；等绑定给 6 位码；连着的看主人账号、换密钥；断开过的一点就连回来。没断开的，最底下都有断开。
import { useEffect, useRef, useState } from 'react';
import type { ChannelId, ChannelView, SettingsError } from '@yuan/shared';
import { channelLogo } from '../channel-logo.ts';
import { byScan, groupCode, unlinked, wantsLogin, wordOf } from '../channel-text.ts';
import { useCopied } from '../copied.ts';
import { Icon } from '../icon.tsx';
import { KeyForm } from '../key-form.tsx';
import { part, reloadForNewBuild } from '../later.tsx';
import { Disconnect, Fixbar, Hero, PushedPage, Steps, Swap } from './page-parts.tsx';
import { Group, Row, Why } from './parts.tsx';
import { UNCONFIRMED, type Read } from './use-settings.ts';

const qr = part(() => import('qrcode'));
type Action = 'disconnect' | 'reconnect';

/** 渠道的动作都是 POST，返回新的渠道视图；SSE 的 channel.updated 也会推，这里先合并让界面立刻动。 */
export async function channelAction(read: Read, id: ChannelId, action: Action): Promise<ChannelView | null> {
  // 断网和被拒一样回 null：按钮放开，状态等 SSE 推。
  const response = await read(`/api/channels/${id}/${action}`, { method: 'POST' }).catch(() => null);
  return response?.ok ? await response.json() as ChannelView : null;
}

/** 去要一张码。码要几秒才来：先摆成在连的样子，不等回话；没要到就回到原样，原因摆在按钮下面。 */
export async function channelLogin(read: Read, channel: ChannelView, merge: (view: ChannelView) => void): Promise<void> {
  const { id, label, owner } = channel;
  merge({ id, label, owner, state: 'connecting' });
  const response = await read(`/api/channels/${id}/login`, { method: 'POST' }).catch(() => null);
  merge(response?.ok ? await response.json() as ChannelView : { ...channel, error: '没有收到确认，请重试' });
}

export function ChannelDetail({ channel, read, merge, onBack }: { channel: ChannelView; read: Read; merge: (view: ChannelView) => void; onBack: () => void }) {
  const [busy, setBusy] = useState<Action | 'save' | null>(null);
  // 没收到确认时手上的那份视图；core 推来或重读到新的一份，那句话就不用说了。
  const [unsure, setUnsure] = useState<ChannelView | null>(null);
  const [why, setWhy] = useState<string | null>(null);
  const { state, label, id } = channel;
  const word = wordOf(channel);
  // 这一页看着它从没登录走过来的：扫完以后接着在那一格里收尾。
  const joining = useRef(false);
  if (unlinked(channel) || (byScan(channel) && state === 'needs_scan')) joining.current = true;
  else if (state === 'disconnected') joining.current = false;
  const staged = byScan(channel) && joining.current;
  const act = async (action: Action) => {
    setBusy(action); setUnsure(null);
    const view = await channelAction(read, id, action);
    if (view) merge(view); else setUnsure(channel);
    setBusy(null);
  };
  const save = async (values: Record<string, string>) => {
    setBusy('save');
    const r = await read(`/api/channels/${id}/secrets`, { method: 'PUT', body: JSON.stringify({ values }) }).catch(() => null);
    setBusy(null);
    // 回来的视图不合并：core 换上新密钥时已经推过「在连」，等绑定的码可能也推到了，合并会盖回旧的。
    return r === null ? UNCONFIRMED : r.ok ? null : (await r.json() as SettingsError).error;
  };
  const down = !staged && (state === 'disconnected' || state === 'connecting');
  const reconnecting = busy === 'reconnect';
  const idle = busy === null;
  const fields = channel.fields?.map(f => ({ ...f, secret: true as const }));
  const link = channel.url ? { label: '获取密钥', url: channel.url } : undefined;
  return <PushedPage from="渠道" label={label} onBack={onBack} data-channel-page={id} data-state={state}>
    <Hero logo={channelLogo(id)} name={label} line={down ? undefined : word.status} warn={word.tone === 'warn'}>
      {channel.paused && <Go act={word.action} spin={reconnecting} disabled={!idle} onClick={() => void act('reconnect')} />}
    </Hero>
    {down && <Fixbar busy={state === 'connecting'} text={reconnecting || state === 'connecting' ? '连接中' : channel.error ?? word.status} warn={state === 'disconnected' && !reconnecting}>
      {state === 'disconnected' && <Go act={word.action} spin={reconnecting} disabled={!idle} onClick={() => void act('reconnect')} />}
    </Fixbar>}
    <Why text={unsure === channel ? UNCONFIRMED : null} />
    {!down && !staged && state !== 'connected' && <Why text={channel.error ?? null} />}
    {state === 'needs_binding' && <Binding channel={channel} />}
    {staged && <Scan channel={channel} onLogin={() => void channelLogin(read, channel, merge)} onCancel={() => void act('disconnect')} />}
    {fields && channel.setup && <div>
      <Steps link={link}>{[<KeyForm key="keys" name={label} fields={fields} busy={!idle} onSubmit={values => void save(values).then(setWhy)} />]}</Steps>
      <Why text={why} />
    </div>}
    {(state === 'connected' || down) && channel.owner && <Group label="绑定账号"><Row label="绑定账号"><span className="set-row-value mono">{channel.owner}</span></Row></Group>}
    {state === 'connected' && !staged && channel.speak_first && <p className="conn-note">{TALK_HOW[id]}</p>}
    {fields && !channel.setup && <Swap name={label} fields={fields} link={link} busy={!idle} onSubmit={save} />}
    {state !== 'off' && !unlinked(channel) && <Disconnect ask={`断开${label}？`} busy={!idle} onYes={() => void act('disconnect')} />}
  </PushedPage>;
}

/** 这一页的主按钮；点的就是它、还没回来时转圈。 */
function Go({ act, spin, disabled, onClick }: { act: string | null; spin: boolean; disabled: boolean; onClick: () => void }) {
  return <button type="button" className="btn btn-primary btn-pill" disabled={disabled} onClick={onClick}>{spin && <i className="spin-ring" aria-hidden="true" />}{act}</button>;
}

function Binding({ channel }: { channel: ChannelView }) {
  const [copied, copy] = useCopied();
  const code = channel.bind_code ?? '';
  const [a, b] = groupCode(code);
  return <div className="ch-middle">
    <p className="ch-code" aria-label="绑定码"><span>{a}</span><span>{b}</span></p>
    <button type="button" className="btn btn-soft btn-pill" onClick={() => copy(code)}><Icon name={copied ? 'check' : 'copy'} />{copied ? '已复制' : '复制'}</button>
    <p className="ch-sentence">用你自己的 {channel.label} 账号，把这 6 位码发给机器人</p>
  </div>;
}

// 扫码那一步各家的说法不一样。
const SCAN_HOW: Partial<Record<ChannelId, string>> = { weixin: '用微信扫一扫', whatsapp: '在 WhatsApp 打开「已关联的设备 → 关联设备」，扫这个码' };
// 连上以后还差的那一步：微信要主人先开口，元才发得过去。WhatsApp 扫上时元自己先说了一句，不用教。
const TALK_HOW: Partial<Record<ChannelId, string>> = { weixin: '在微信里先给它发一句话，元才能主动发消息给你' };

/** 登录从头到尾都在这一格里：要码的按钮、等码、码、过期了换一张、连上了。格子大小不变，下面那句跟着换。 */
function Scan({ channel, onLogin, onCancel }: { channel: ChannelView; onLogin: () => void; onCancel: () => void }) {
  const [svg, setSvg] = useState('');
  const { state, qr: text, owner, error } = channel;
  useEffect(() => {
    if (!text) return;
    let live = true;
    void qr.get().then(async m => { const s = await m.default.toString(text, { type: 'svg', margin: 0, color: { dark: '#000000', light: '#0000' } }); if (live) setSvg(s); }, reloadForNewBuild);
    return () => { live = false; };
  }, [text]);
  const done = state === 'connected';
  const waiting = state === 'connecting';
  const asks = wantsLogin(channel);
  const expired = state === 'needs_scan' && !text && svg !== '';
  const say = channel.speak_first ? TALK_HOW[channel.id] : text ? SCAN_HOW[channel.id] : null;
  return <div className="ch-middle">
    <div className="ch-qr" role={text ? 'img' : undefined} aria-label={text ? '登录二维码' : undefined} data-expired={expired} data-blank={text || expired ? undefined : ''}>
      <div className="ch-qr-art" dangerouslySetInnerHTML={{ __html: text || expired ? svg : '' }} />
      {waiting && <i className="spin-ring" role="status" aria-label="连接中" />}
      {asks && <button type="button" className="btn btn-pill" onClick={onLogin}>{expired ? '刷新' : '扫码登录'}</button>}
      {done && <span className="ch-done"><Icon name="check" /></span>}
    </div>
    {asks && <Why text={error ?? (expired ? '二维码已过期' : null)} />}
    {say && <p className="ch-sentence">{say}</p>}
    {(waiting || state === 'needs_scan') && owner === null && <button type="button" className="link-btn" onClick={onCancel}>取消</button>}
  </div>;
}
