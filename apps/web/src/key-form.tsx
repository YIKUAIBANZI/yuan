// 填几格再连：连接器、渠道都是这一块。忙不忙、没连上的那句话由外面管。
import { useState } from 'react';
import type { McpField } from '@yuan/shared';
import { imeKey } from './ime.ts';

export function KeyForm({ name, fields, link, busy, go = '连接', onSubmit, onClose }: {
  name: string; fields: McpField[]; /** 去哪拿。 */ link?: { label: string; url: string }; busy: boolean; /** 交出去那颗按钮上的字。 */ go?: string;
  onSubmit: (values: Record<string, string>) => void; /** 收起；一直摊开的不给。 */ onClose?: () => void;
}) {
  const [values, setValues] = useState<Record<string, string>>({});
  const ready = fields.every(f => values[f.id]?.trim());
  return <form className="key-form" aria-label={name}
    onSubmit={e => { e.preventDefault(); if (ready && !busy) onSubmit(values); }}
    // Esc 只收起这一块，不顺手关掉整张设置卡。
    onKeyDown={e => { if (onClose && e.key === 'Escape' && !imeKey(e)) { e.preventDefault(); onClose(); } }}>
    {fields.map((f, i) => <input key={f.id} className="field" placeholder={f.label} aria-label={`${name} ${f.label}`} value={values[f.id] ?? ''} disabled={busy}
      autoFocus={i === 0} type={f.secret ? 'password' : 'text'} autoComplete="off" spellCheck={false}
      onChange={e => setValues(v => ({ ...v, [f.id]: e.target.value }))}
      // 只有一格密钥时，贴进空格子就连。
      onPaste={e => {
        const pasted = e.clipboardData.getData('text').trim();
        if (fields.length !== 1 || !f.secret || values[f.id] || !pasted) return;
        e.preventDefault(); setValues({ [f.id]: pasted }); onSubmit({ [f.id]: pasted });
      }} />)}
    <div className="key-form-foot">
      {link && <a className="link-btn" href={link.url} target="_blank" rel="noopener noreferrer">{link.label}</a>}
      <button type="submit" className="btn btn-primary btn-pill" disabled={!ready || busy}>{busy && <i className="spin-ring" aria-hidden="true" />}{busy ? '连接中' : go}</button>
    </div>
  </form>;
}
