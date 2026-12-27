import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { BotView } from '@yuan/shared';
import type { Bots } from './bots.ts';
import { Sheet, SheetHead } from './sheet.tsx';

/** 新建 bot：只要名字。建好它马上在自己的对话里先开口，照已知的说打算接什么，猜不出来才问；岗位说明和技能它自己定。 */
export function NewBot({ open, bots, onClose, onCreated }: { open: boolean; bots: Bots; onClose: () => void; onCreated: (view: BotView) => void }) {
  return <Sheet id="new-bot" label="新建 bot" open={open} onClose={onClose} className="sheet-narrow">
    <Form bots={bots} onClose={onClose} onCreated={onCreated} />
  </Sheet>;
}

function Form({ bots, onClose, onCreated }: { bots: Bots; onClose: () => void; onCreated: (view: BotView) => void }) {
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const nameBox = useRef<HTMLInputElement>(null);
  // showModal 会把焦点给关闭钮：等它开完落到名字上。
  useEffect(() => { requestAnimationFrame(() => nameBox.current?.focus()); }, []);
  const ready = name.trim() !== '' && !busy;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!ready) return;
    setBusy(true);
    setError('');
    void bots.create({ name: name.trim() }).then(view => { onClose(); onCreated(view); },
      (e: unknown) => { setError(e instanceof Error ? e.message : String(e)); setBusy(false); });
  };
  return <>
    <SheetHead title="新建 bot" onClose={onClose} />
    <form className="form sheet-body" onSubmit={submit}>
      <input ref={nameBox} className="field" aria-label="名字" placeholder="名字" maxLength={20} autoComplete="off" value={name} onChange={e => setName(e.target.value)} />
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="form-actions">
        <button type="submit" className="btn btn-primary" disabled={!ready}>创建</button>
      </div>
    </form>
  </>;
}
