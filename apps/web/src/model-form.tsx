// 资料 → 模型 → 添加模型 / 改一个自己加的模型。能选的接口格式、地址后面补的那段、最大输出的默认值、预置的服务商和型号都听 core 的 /api/brain。
// 密钥只往 core 送，回来的数据里没有它：改的时候那一格空着，不填就是不换。
import { useId, useState } from 'react';
import type { FormEvent } from 'react';
import type { BrainId, BrainResponse, CustomModelInput } from '@yuan/shared';
import type { Brain } from './brain.tsx';
import { Icon } from './icon.tsx';
import { Menu } from './menu.tsx';

type Draft = Omit<CustomModelInput, 'max_tokens'> & { max_tokens: string };

const start = (data: BrainResponse, id: BrainId | null, preset: string): Draft => {
  const m = data.brains.find(b => b.id === id)?.custom;
  const p = data.presets.find(x => x.id === preset);
  return m ? { ...m, max_tokens: String(m.max_tokens), key: '' }
    : { api: p?.api ?? data.formats[0]?.id ?? 'openai-completions', url: p?.url ?? '', full_url: false, model: '', label: '', max_tokens: String(data.max_tokens), key: '' };
};

/** 密钥框：能切显隐；stored 时占位写「已存」，留空是不换。 */
export function KeyInput({ id, value, stored, required, onChange }: { id: string; value: string; stored: boolean; required?: boolean; onChange: (key: string) => void }) {
  const [shown, setShown] = useState(false);
  return <span className="field-box">
    <input id={id} className="mono" type={shown ? 'text' : 'password'} autoComplete="off" spellCheck={false} required={required}
      placeholder={stored ? '已存' : undefined} value={value} onChange={event => onChange(event.target.value)} />
    <button type="button" className="icon-btn" aria-label={shown ? '隐藏密钥' : '显示密钥'} title={shown ? '隐藏' : '显示'} aria-pressed={shown} onClick={() => setShown(!shown)}><Icon name={shown ? 'eye' : 'eyeOff'} /></button>
  </span>;
}

/** id 为 null 是新加，preset 是在「添加提供方」里挑好的那家（'' 是自定义）。存之前 core 会真连一次：没过把原因写在按钮旁边，过了交给 onSaved。 */
export function ModelForm({ brain, data, id, preset: picked = '', onBack, onSaved }: { brain: Brain; data: BrainResponse; id: BrainId | null; preset?: string; onBack: () => void; onSaved: () => void }) {
  const view = data.brains.find(b => b.id === id);
  const [initial] = useState(() => start(data, id, picked));
  const [draft, setDraft] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  // 新加时选的预置：选了就把接口格式和地址填好，模型 ID 旁边能从这家的型号里挑。填好的都还能改。
  const [presetId, setPresetId] = useState(picked);
  const preset = data.presets.find(p => p.id === presetId);
  const choosePreset = (next: string) => {
    setPresetId(next);
    const p = data.presets.find(x => x.id === next);
    if (p) { setDraft(d => ({ ...d, api: p.api, url: p.url, full_url: false, model: p.models.some(m => m.id === d.model) ? d.model : '' })); setError(null); }
  };
  const ids = useId();
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => { setDraft(d => ({ ...d, [key]: value })); setError(null); };
  const format = data.formats.find(f => f.id === draft.api);
  const tokens = Number(draft.max_tokens);
  const dirty = (Object.keys(initial) as (keyof Draft)[]).some(k => draft[k] !== initial[k]);
  // 没填全不把按钮灰掉：照样能点，浏览器自己停在缺的那一格上（required、min）。
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    const failed = await brain.saveModel(id, { ...draft, url: draft.url.trim(), model: draft.model.trim(), label: draft.label.trim(), max_tokens: tokens });
    setBusy(false);
    if (failed === null) onSaved(); else setError(failed);
  };
  // 删除被拒（或没收到确认）就留在这页把原因摆出来，不当删掉了退回去。
  const remove = async () => {
    if (id === null) return;
    setBusy(true);
    const failed = await brain.removeModel(id);
    setBusy(false);
    if (failed === null) onBack(); else setError(failed);
  };
  const title = id === null ? '添加模型' : view?.label ?? '';
  return <section className="thread" aria-label={title}>
    <header className="thread-head">
      <button type="button" className="icon-btn" aria-label="返回" title="返回" onClick={onBack}><Icon name="back" /></button>
      <div className="thread-heading"><h2 className="thread-title"><span className="thread-title-text">{title}</span></h2></div>
    </header>
    <form className="thread-body form" onSubmit={event => void submit(event)}>
      {id === null && data.presets.length > 0 && <div className="form-field">
        <label className="form-label" htmlFor={`${ids}preset`}>服务商</label>
        <span className="field-box">
          <select id={`${ids}preset`} value={presetId} onChange={event => choosePreset(event.target.value)}>
            <option value="">自定义</option>
            {data.presets.map(p => <option key={p.id} value={p.id}>{p.label}</option>)}
          </select>
          <span className="field-mark"><Icon name="chevron" /></span>
        </span>
      </div>}
      <div className="form-field">
        <label className="form-label" htmlFor={`${ids}api`}>接口格式</label>
        <span className="field-box">
          <select id={`${ids}api`} value={draft.api} onChange={event => set('api', event.target.value as Draft['api'])}>
            {data.formats.map(f => <option key={f.id} value={f.id}>{f.label}</option>)}
          </select>
          <span className="field-mark"><Icon name="chevron" /></span>
        </span>
      </div>
      <div className="form-field">
        <div className="label-row">
          <label className="form-label" htmlFor={`${ids}url`}>请求地址</label>
          <label className="form-opt" htmlFor={`${ids}full`}>完整 URL</label>
          <button type="button" id={`${ids}full`} className="switch" role="switch" aria-checked={draft.full_url} onClick={() => set('full_url', !draft.full_url)} />
        </div>
        <span className="field-box">
          <input id={`${ids}url`} className="mono" type="url" inputMode="url" autoComplete="off" spellCheck={false} required
            placeholder={format ? draft.full_url ? `${format.example}${format.suffix}` : format.example : undefined}
            value={draft.url} onChange={event => set('url', event.target.value)} />
          {/* 填了地址才跟上要补的那段；空着时整格留给占位的例子。 */}
          {!draft.full_url && format && draft.url !== '' && <span className="field-suffix mono" aria-label="补在后面">{format.suffix}</span>}
        </span>
      </div>
      <div className="form-field">
        <label className="form-label" htmlFor={`${ids}model`}>模型 ID</label>
        <span className="field-box">
          <input id={`${ids}model`} className="mono" autoComplete="off" spellCheck={false} required placeholder={preset?.models[0]?.id} value={draft.model} onChange={event => set('model', event.target.value)} />
          {preset && preset.models.length > 0 && <span className="field-pick"><Menu label="挑一个型号" icon={<Icon name="chevron" />} options={preset.models.map(m => [m.id, m.label] as const)} value={draft.model} onChange={model => set('model', model)} /></span>}
        </span>
      </div>
      <div className="form-field">
        <label className="form-label" htmlFor={`${ids}label`}>展示名称</label>
        <span className="field-box">
          <input id={`${ids}label`} autoComplete="off" maxLength={64} placeholder={draft.model.trim()} value={draft.label} onChange={event => set('label', event.target.value)} />
        </span>
      </div>
      <div className="form-field">
        <label className="form-label" htmlFor={`${ids}key`}>API 密钥</label>
        <KeyInput id={`${ids}key`} required={id === null} stored={id !== null && !view?.unavailable} value={draft.key} onChange={key => set('key', key)} />
      </div>
      <details className="form-more">
        <summary><span>高级配置</span><Icon name="chevron" /></summary>
        <div className="form-field">
          <label className="form-label" htmlFor={`${ids}max`}>最大输出</label>
          <span className="field-box">
            <input id={`${ids}max`} className="mono" type="number" inputMode="numeric" min={1} step={1} required value={draft.max_tokens} onChange={event => set('max_tokens', event.target.value)} />
            <span className="field-suffix">token</span>
          </span>
        </div>
      </details>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="form-actions">
        {id !== null && (confirming
          ? <p className="confirm-inline" role="group" aria-label="确认删除">删除 {title}？
            <button type="button" className="link-btn link-danger" disabled={busy} onClick={() => void remove()}>删除</button>
            <button type="button" className="link-btn" onClick={() => setConfirming(false)}>取消</button></p>
          : <button type="button" className="btn btn-danger form-remove" onClick={() => setConfirming(true)}>删除</button>)}
        {dirty && !busy && <button type="button" className="btn" onClick={() => { setDraft(initial); setPresetId(picked); setError(null); }}>重置</button>}
        <button type="submit" className="btn btn-primary" disabled={busy}>{busy ? '连接中' : id === null ? '添加模型' : '保存'}</button>
      </div>
    </form>
  </section>;
}
