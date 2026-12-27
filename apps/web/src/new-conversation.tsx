import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { ConversationView, FolderRef } from '@yuan/shared';
import { Avatar } from './avatar.tsx';
import type { Conversations } from './conversations.ts';
import { Icon } from './icon.tsx';
import { Sheet, SheetHead } from './sheet.tsx';
import type { BoardRead } from './task-thread.tsx';
import { readLocal, writeLocal } from './ui-state.ts';

const FOLDER_KEY = 'yuan.conv-folder';
const isFolder = (v: unknown): v is FolderRef => typeof v === 'object' && v !== null && 'path' in v && typeof v.path === 'string' && 'label' in v && typeof v.label === 'string';

/** 新建对话：挑一家本机 agent、挑它干活的文件夹（记着上回那个），创建。 */
export function NewConversation({ open, convs, read, onClose, onCreated }: {
  open: boolean; convs: Conversations; read: BoardRead; onClose: () => void; onCreated: (view: ConversationView) => void;
}) {
  return <Sheet id="new-conversation" label="新建对话" open={open} onClose={onClose} className="sheet-narrow">
    <Form convs={convs} read={read} onClose={onClose} onCreated={onCreated} />
  </Sheet>;
}

function Form({ convs, read, onClose, onCreated }: { convs: Conversations; read: BoardRead; onClose: () => void; onCreated: (view: ConversationView) => void }) {
  const [agent, setAgent] = useState(convs.agents.find(a => a.ok)?.id ?? '');
  const [folder, setFolder] = useState<FolderRef | null>(readLocal(FOLDER_KEY, null, (v): v is FolderRef | null => v === null || isFolder(v)));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const folderBtn = useRef<HTMLButtonElement>(null);
  const firstRow = useRef<HTMLButtonElement>(null);
  // showModal 会把焦点给关闭钮：等它开完，挑好了那一家就落到文件夹，一家都挑不了落到第一行。
  useEffect(() => { requestAnimationFrame(() => (agent !== '' ? folderBtn : firstRow).current?.focus()); }, []);
  // 系统的文件夹面板由 core 弹（浏览器拿不到真实路径）；主人点了取消是 204。
  const pick = () => {
    setError('');
    void read('/api/folders/pick', { method: 'POST' }).then(async r => {
      if (r.status === 204) return;
      if (!r.ok) { setError((await r.json().catch(() => null) as { error?: string } | null)?.error ?? `选择失败（${r.status}）`); return; }
      const got = await r.json() as FolderRef;
      setFolder(got);
      writeLocal(FOLDER_KEY, got);
    });
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (agent === '' || folder === null || busy) return;
    setBusy(true);
    setError('');
    void convs.create({ kind: 'agent', agent, cwd: folder.path }).then(view => { onClose(); onCreated(view); },
      (e: unknown) => { setError(e instanceof Error ? e.message : String(e)); setBusy(false); });
  };
  return <>
    <SheetHead title="新建对话" onClose={onClose} />
    <form className="form sheet-body" onSubmit={submit}>
      <div className="new-conv-agents" role="radiogroup" aria-label="agent">
        {convs.agents.map((a, i) => <button key={a.id} ref={i === 0 ? firstRow : undefined} type="button" role="radio" className="new-conv-agent" aria-checked={agent === a.id}
          aria-disabled={!a.ok} onClick={a.ok ? () => setAgent(a.id) : undefined}>
          <Avatar name={a.label} size="m" />
          <span className="new-conv-agent-name">{a.label}</span>
          {!a.ok && <span className="new-conv-agent-word">{a.word}</span>}
          {agent === a.id && <Icon name="check" />}
        </button>)}
      </div>
      <button ref={folderBtn} type="button" className="field-box new-conv-folder" onClick={pick}>
        <Icon name="folder" /><span data-empty={folder === null ? '' : undefined}>{folder?.label ?? '文件夹'}</span>
      </button>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="form-actions">
        <button type="submit" className="btn btn-primary" disabled={agent === '' || folder === null || busy}>创建</button>
      </div>
    </form>
  </>;
}
