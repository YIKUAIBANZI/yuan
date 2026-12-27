// 填几格再连：连接器目录、搜索、渠道都是这一块。忙不忙、没连上的那句话由外面管。
import { useState } from 'react';
import type { ReactNode } from 'react';
import type { McpCatalogField } from '@yuan/shared';

export function KeyForm({ name, fields, url, busy, callback, onSubmit, onClose }: {
  name: string; fields: McpCatalogField[]; /** 去哪拿。 */ url?: string; busy: boolean; callback?: ReactNode;
  onSubmit: (values: Record<string, string>) => void; /** 收起；一直摊开的不给。 */ onClose?: () => void;
}) {
  const [values, setValues] = useState<Record<string, string>>({});
  const ready = fields.every(f => values[f.id]?.trim());
  return <form className="cat-form" aria-label={name} data-callback={callback === undefined ? undefined : ''}
    onSubmit={e => { e.preventDefault(); if (ready && !busy) onSubmit(values); }}
    // Esc 只收起这一块，不顺手关掉整张设置卡。
    onKeyDown={e => { if (onClose && e.key === 'Escape') { e.preventDefault(); onClose(); } }}>
    <div className="cat-fields">
      {fields.map((f, i) => <input key={f.id} className="cat-input" placeholder={f.label} aria-label={`${name} ${f.label}`} value={values[f.id] ?? ''} disabled={busy}
        autoFocus={i === 0} type={f.secret ? 'password' : 'text'} autoComplete={f.secret ? 'off' : undefined} spellCheck={f.secret ? false : undefined}
        onChange={e => setValues(v => ({ ...v, [f.id]: e.target.value }))}
        // 只有一格钥匙时，贴进空格子就连，和底下贴规格那张卡一样。
        onPaste={e => {
          const pasted = e.clipboardData.getData('text').trim();
          if (fields.length !== 1 || !f.secret || values[f.id] || !pasted) return;
          e.preventDefault(); setValues({ [f.id]: pasted }); onSubmit({ [f.id]: pasted });
        }} />)}
    </div>
    {callback}
    <div className="cat-actions">
      {url && <a className="link-btn" href={url} target="_blank" rel="noopener noreferrer">获取</a>}
      <button type="submit" className="btn btn-soft cat-btn" disabled={!ready || busy}>{busy && <i className="pulse-ring" aria-hidden="true" />}连接</button>
    </div>
  </form>;
}
