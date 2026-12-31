import { useEffect, useRef, useState } from 'react';
import type { ComponentProps } from 'react';
import { imeKey } from './ime.ts';
import { BridgeLog, type Item } from './bridge-log.tsx';
import { Mark, names, type Contact } from './bridge-mark.tsx';
import { Pairing } from './bridge-pairing.tsx';
import type { Target } from './bridge-desk.tsx';
import { ChatHead } from './chat-head.tsx';
import { Icon } from './icon.tsx';
import type { Read } from './settings/use-settings.ts';
import { TooLong, overLength } from './too-long.tsx';
import type { HeadStatus } from './ui-state.ts';

type HeadProps = Pick<ComponentProps<typeof ChatHead>, 'expand' | 'tasks'>;

/** 顶栏名字后面那几个字：连没连着，元能不能自己派活。 */
function headStatus(contact: Contact, loaded: boolean, offline: boolean): HeadStatus {
  if (offline) return { icon: 'connectors', text: '信箱连接中断，正在重新连接', tone: 'warn' };
  if (!loaded) return { icon: 'connectors', text: '连接中' };
  if (contact.state === 'verified') return contact.transport !== 'mail' ? { icon: 'check', text: '本机已配对' } : { icon: 'mail', text: contact.automatic ? '自主派出任务' : '派出任务需确认' };
  if (contact.state === 'waiting') return { icon: 'clock', text: '等待回信' };
  return { icon: 'connectors', text: contact.verified ? '重新连接' : '未连接' };
}

/** core 收一封信的上限。 */
const TEXT_MAX = 16000;

/** name：元叫什么，它派的活、它的验收都署这个名。 */
export function BridgeDesk({ read, target, name, expand, tasks }: { read: Read; target: Target | null; name: string } & HeadProps) {
  const [drafts, setDrafts] = useState<Partial<Record<Target, string>>>({});
  if (!target) return null;
  return <section className="board-chat bridge" data-pane="chat" aria-label={names[target] + ' 对话'}>
    <Mailbox key={target} read={read} target={target} name={name} expand={expand} tasks={tasks} text={drafts[target] ?? ''}
      change={text => setDrafts(prev => ({ ...prev, [target]: text }))} />
  </section>;
}

function Mailbox({ read, target, name, expand, tasks, text, change }: { read: Read; target: Target; name: string; text: string; change: (s: string) => void } & HeadProps) {
  const [items, setItems] = useState<Item[]>([]);
  const [contact, setContact] = useState<Contact>({ state: 'new' });
  const [setup, setSetup] = useState<boolean | null>(null);
  const previous = useRef<string | undefined>(undefined);
  const [loaded, setLoaded] = useState(false);
  const [offline, setOffline] = useState(false);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [revision, refresh] = useState(0);
  const log = useRef<HTMLDivElement>(null);
  const retry = useRef<{ text: string; key: string } | null>(null);
  const pinned = useRef(true);
  useEffect(() => {
    const abort = new AbortController();
    let timer: number;
    async function load() {
      try {
        const response = await read('/api/bridge?provider=' + target, { signal: abort.signal });
        if (!response.ok) throw new Error();
        const data = await response.json();
        if (!abort.signal.aborted) {
          const current: Contact = data.contact ?? { state: 'new' };
          if (previous.current !== current.state) {
            if (current.state === 'verified' && previous.current !== 'verified') setSetup(false);
            previous.current = current.state;
            window.dispatchEvent(new Event('yuan:bridge'));
          }
          setContact(current); setItems(data.items); setLoaded(true); setOffline(false);
        }
      } catch { if (!abort.signal.aborted) setOffline(true); }
      if (!abort.signal.aborted) timer = window.setTimeout(load, previous.current === 'waiting' ? 1000 : 2500);
    }
    void load();
    return () => { abort.abort(); window.clearTimeout(timer); };
  }, [read, target, revision]);
  useEffect(() => {
    if (pinned.current && log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [items, setup]);

  const over = overLength(text.trim(), TEXT_MAX);
  async function post(id?: string, approve?: boolean) {
    if (busy || (!id && (!text.trim() || over > 0))) return;
    setBusy(true);
    setFailed(false);
    if (!id && retry.current?.text !== text) retry.current = { text, key: crypto.randomUUID() };
    try {
      const response = await read('/api/bridge' + (id ? '/decision' : ''), {
        method: 'POST', body: JSON.stringify({ ...(id ? { id, approve } : { provider: target, ...retry.current }), connection: contact.state==='verified'?contact.connection:undefined }),
      });
      if (!response.ok) throw new Error();
      window.dispatchEvent(new Event('yuan:bridge'));
      if (!id) { change(''); retry.current = null; pinned.current = true; }
    } catch { setFailed(true); } finally { setBusy(false); refresh(n => n + 1); }
  }

  const verified = contact.state === 'verified';
  const who = contact.name || names[target];
  const pairing = loaded && !offline && (setup ?? (!verified && !items.length && !text));
  const send = verified ? contact.transport === 'mail' ? '发送' : '发到本机' : '存入本机';
  return <>
    <ChatHead who={{ mark: <Mark target={target} contact={contact} /> }} name={who} state="idle" avatar="idle" asking={null}
      status={headStatus(contact, loaded, offline)} label={`${who}的连接`} profileOpen={pairing} onProfile={() => setSetup(!pairing)}
      expand={expand} tasks={tasks} onWheel={e => { if (log.current) log.current.scrollTop += e.deltaY; }} />
    {pairing ? <Pairing target={target} contact={contact} read={read} close={() => setSetup(false)}
      reload={() => { refresh(n => n+1); window.dispatchEvent(new Event('yuan:bridge')); }} /> : <>
      <BridgeLog items={items} contact={contact} target={target} name={name} busy={busy} decide={(id, approve) => void post(id, approve)} logRef={log} pinned={pinned} />
      <div className="composer-dock">
        <form className="composer" onSubmit={e => { e.preventDefault(); void post(); }}>
          <div className="bar composer-row"><div className="composer-line">
            {/* 存的时候只锁不禁用：禁用会丢焦点，接着打字得再点一次。 */}
            <textarea className="bar-input composer-input" rows={1} value={text} readOnly={busy} onChange={e => change(e.target.value)}
              aria-label="消息正文" placeholder={verified ? `给${who}发消息` : `给${who}留言，先保存到本机`} onKeyDown={e => {
                if (e.key === 'Enter' && !e.shiftKey && !imeKey(e)) { e.preventDefault(); void post(); }
              }} />
            {text.trim() && <button className="bar-go composer-send" aria-label={send} title={send} disabled={busy || over > 0}><Icon name="send" /></button>}
          </div></div>
          <TooLong over={over} max={TEXT_MAX} />
          {failed && <p className="form-error" role="alert">没有收到确认，请重试</p>}
        </form>
      </div>
    </>}
  </>;
}
