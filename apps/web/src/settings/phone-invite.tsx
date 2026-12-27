// 设置 → 通用 → 设备 →「连手机」：一张五分钟的码。扫成了设备列表会多一行，这里自己收起。
import { useEffect, useState } from 'react';
import type { PhoneInvite as Invite, SettingsError } from '@yuan/shared';
import { useCopied } from '../copied.ts';
import { Icon } from '../icon.tsx';
import { part, reloadForNewBuild } from '../later.tsx';
import type { Read } from './use-settings.ts';

const qr = part(() => import('qrcode'));

export function PhoneInvite({ read }: { read: Read }) {
  const [svg, setSvg] = useState('');
  const [link, setLink] = useState('');
  const [error, setError] = useState('');
  const [expired, setExpired] = useState(false);
  const [round, setRound] = useState(0);
  const [copied, copy] = useCopied();
  useEffect(() => {
    let live = true; let timer = 0;
    setExpired(false); setError('');
    void read('/api/settings/devices/phone', { method: 'POST', body: '{}' }).then(async r => {
      const body = await r.json() as Invite | SettingsError;
      if (!live) return;
      if ('error' in body) { setError(body.error); return; }
      setLink(body.link);
      timer = window.setTimeout(() => setExpired(true), Date.parse(body.expires_at) - Date.now());
      const code = await qr.get().catch(() => { void reloadForNewBuild(); return null; });
      if (!code) return;
      const art = await code.default.toString(body.link, { type: 'svg', margin: 0, color: { dark: '#000000', light: '#0000' } });
      if (live) setSvg(art);
    }).catch(() => { if (live) setError('无法连接到元'); });
    return () => { live = false; window.clearTimeout(timer); };
  }, [read, round]);
  if (error) return <div className="device-phone"><p className="ch-error" role="alert">{error}</p><button type="button" className="btn" onClick={() => setRound(n => n + 1)}>重试</button></div>;
  return <div className="device-phone">
    <div className="ch-qr" role="img" aria-label="连接手机的二维码" data-expired={expired}>
      <div className="ch-qr-art" dangerouslySetInnerHTML={{ __html: svg }} />
      {expired && <button type="button" className="btn" onClick={() => setRound(n => n + 1)}>刷新</button>}
    </div>
    <p className="ch-sentence">{expired ? '二维码已过期。' : '请用 iPhone 上的元扫描。'}</p>
    {!expired && link && <button type="button" className="btn" onClick={() => copy(link)}><Icon name={copied ? 'check' : 'copy'} />{copied ? '复制了' : '复制链接'}</button>}
  </div>;
}
