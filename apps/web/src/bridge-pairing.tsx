import { useState } from 'react';
import type { Target } from './bridge-desk.tsx';
import type { Read } from './settings/use-settings.ts';
import { Mark, names, type Contact } from './bridge-mark.tsx';

const platforms = {
  dots: { url: 'https://chatgpt.com/', help: 'https://help.openai.com/en/articles/20001530-getting-started-with-your-dot',
    create: '打开 ChatGPT 的 Dots，按提示设置你的 dot。', select: '在 ChatGPT 中打开想连接的 dot。' },
  muse: { url: 'https://ai.meta.com/muse/', help: 'https://ai.meta.com/muse/download',
    create: '在官方应用中完成 Muse 初始设置。', select: '打开 Muse，确认当前账号和助手。' },
  duet: { url: 'https://claude.ai/duet', help: 'https://support.claude.com/en/articles/17631495-get-started-with-claude-duet',
    create: '登录 Claude，按提示启用 Duet。', select: '打开 Claude Duet，确认当前账号。' },
};

async function thumbnail(file: File) {
  if (file.size > 5_000_000 || !['image/png','image/jpeg','image/webp'].includes(file.type)) throw new Error();
  const bitmap = await createImageBitmap(file);
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 160;
  const edge = Math.min(bitmap.width,bitmap.height);
  canvas.getContext('2d')?.drawImage(bitmap,(bitmap.width-edge)/2,(bitmap.height-edge)/2,edge,edge,0,0,160,160);
  bitmap.close();
  return canvas.toDataURL('image/jpeg',0.88);
}

export function Pairing({ target, contact, read, close, reload }: {
  target: Target; contact: Contact; read: Read; close: () => void; reload: () => void;
}) {
  const [step, setStep] = useState<'start' | 'existing' | 'create' | 'test'>('start');
  const [name, setName] = useState(contact.name ?? '');
  const [avatar, setAvatar] = useState<string>();
  const [error, setError] = useState('');
  const [address,setAddress]=useState(contact.address ?? '');
  const [automatic,setAutomatic]=useState(false);
  async function connectMail(){
    setBusy(true);setError('');
    try{
      const response=await read('/api/bridge/connect',{method:'POST',body:JSON.stringify({provider:target,address:address.trim(),automatic})});
      if(!response.ok){setError((await response.json()).error);return;}
      reload();
    }catch{setError('连接请求失败，请检查元是否在线。');}finally{setBusy(false);}
  }
  const [busy, setBusy] = useState(false);
  const [disconnect, ask] = useState(false);
  const info = platforms[target];
  const verified = contact.state === 'verified';
  const waiting = contact.state === 'waiting';
  const number = waiting ? 3 : step === 'start' ? 1 : step === 'test' ? 3 : 2;
  async function act(action: 'start' | 'disconnect' | 'edit') {
    setBusy(true); setError('');
    try {
      const profile = action === 'edit' ? { name: name.trim() || undefined, avatar } : undefined;
      const response = await read('/api/bridge/pair', { method: 'POST', body: JSON.stringify({ provider: target, action, profile }) });
      if (!response.ok) throw new Error();
      reload();
      if (action !== 'start') close();
    } catch { setError('操作没有完成，请检查连接和资料后重试。'); }
    finally { setBusy(false); }
  }

  return <div className="pair-scroll"><div className="pair-flow">
    {avatar && <Mark target={target} contact={{ ...contact, avatar }} />}
    {!verified && <ol aria-label="连接步骤">{['选择助手','平台设置','验证回信'].map((title,i) =>
      <li key={title} aria-current={i+1 === number ? 'step' : undefined}>{i+1} {title}</li>)}</ol>}
    {verified ? <>
      {contact.transport==='mail'?<>
        <h2>邮件和 MCP 已验证</h2>
        <p>{contact.address}<br/>{contact.automatic?'允许元自主派出任务':'派出任务前逐条确认'}。更换邮箱或权限请先断开。</p>
      </>:<>
      <h2>本机信箱已配对</h2>
      <p>资料由客户端提供，可在这里修改。平台账号尚未验证。</p>
      <label>显示名称<input value={name} maxLength={48} placeholder={names[target]} onChange={e => setName(e.target.value)} /></label>
      <label>更换头像<input type="file" accept="image/png,image/jpeg,image/webp" onChange={async e => {
        const file = e.target.files?.[0];
        if (!file) return;
        setBusy(true); setError('');
        try { setAvatar(await thumbnail(file)); } catch { setError('请选择 5 MB 以内的 PNG、JPEG 或 WebP 图片。'); }
        finally { setBusy(false); }
      }} /></label>
      <button className="pair-primary" disabled={busy} onClick={() => void act('edit')}>保存资料</button></>}
      {disconnect ? <><p>断开后停止收发，保留头像、昵称和本机记录。</p>
        <button disabled={busy} onClick={() => void act('disconnect')}>确认断开</button></>
        : <button onClick={() => ask(true)}>断开连接</button>}
    </> : waiting ? <>
      {contact.transport==='mail'?<>
        <h2>等待验证回信</h2>
        <p>请在 {names[target]} 查看 MCP 授权请求。验证期间可离开此页。</p>
        <button disabled={busy} onClick={()=>void act('disconnect')}>取消连接</button>
      </>:<>
      <h2>等待客户端回信</h2>
      <p>请让对应的本机客户端读取连接请求，回复一句问候。收到回信后，左栏头像会亮起。</p></>}
      <p>请求在 {new Date(contact.expires ?? 0).toLocaleTimeString('zh-CN')} 失效，可以先离开。</p>
      <button disabled={busy} onClick={() => void act('disconnect')}>取消验证</button>
    </> : step === 'start' ? <>
      <h2>{contact.verified ? '重新连接 ' : '连接 '}{names[target]}</h2>
      <p>{contact.state === 'expired' ? '验证已过期，重新配对后可继续使用。' : '选择你要一起工作的助手。'}</p>
      <button className="pair-primary" onClick={() => setStep('existing')}>连接已有助手</button>
      <button onClick={() => setStep('create')}>{target === 'dots' ? '创建新助手' : '首次设置助手'}</button>
      {target!=='duet' && <button className="pair-primary" onClick={()=>setStep('test')}>用助手邮箱连接</button>}
      {contact.state==='failed' && <small role="alert">验证未通过，请检查 Gmail、助手审批和 MCP 服务后重试。</small>}
    </> : step !== 'test' ? <>
      <h2>{step === 'create' ? '先设置助手' : '确认要连接的助手'}</h2>
      <p>{step === 'create' ? info.create : info.select} 完成后回到元。</p>
      <a className="pair-primary" href={step === 'create' ? info.help : info.url} target="_blank" rel="noreferrer">打开{step === 'create' ? '官方设置指南' : names[target]} ↗</a>
      <button onClick={() => setStep('test')}>下一步</button>
      <button onClick={() => setStep('start')}>上一步</button>
    </> : <>
      <h2>验证信箱</h2>
      {target==='duet'?<p>仅打开平台不会连接账号。</p>:<>
        <p>{target==='muse'?'先在 Muse 验证你的 Gmail，并连接 YUAN Muse Test。':'请用小 d 所属账号的 Gmail，并启动 YUAN 信箱隧道。'}</p>
        <label>助手专属邮箱<input type="email" autoComplete="off" value={address} placeholder={target==='muse'?'…@muse.ai':'…@dotmail.com'} onChange={e=>setAddress(e.target.value)}/></label>
        <label className="mail-auto"><input type="checkbox" checked={automatic} onChange={e=>setAutomatic(e.target.checked)}/>允许元自主派出任务，无需逐条确认</label>
        <small>由 Gmail 发送一次验证邮件。配对后仅发送新消息及获准任务，邮件含单条消息的访问凭证。{target==='muse'?'正文经 banzi 中继暂存，最长一小时。':''}</small>
        <button className="pair-primary" disabled={busy||!address.trim()} onClick={()=>void connectMail()}>发送验证邮件</button>
      </>}
      <details><summary>已有本机 MCP 客户端</summary>
        <p>只配对你信任的客户端。配对后它可领取此信箱已有和新增的待处理消息，并读取相关上下文。验证有效期 24 小时。</p>
        <p>在本机客户端调用 get_bridge_status，将返回的 challenge 和一句 greeting 交给 confirm_pairing。可附 name 和 avatar。</p>
        <button className="pair-primary" disabled={busy} onClick={() => void act('start')}>开始本机配对</button>
      </details>
      <button onClick={() => setStep('start')}>重新选择</button>
    </>}
    {error && <p role="alert">{error}</p>}
    <button className="pair-later" onClick={close}>{verified ? '返回对话' : '先用本机信箱'}</button>
  </div></div>;
}
