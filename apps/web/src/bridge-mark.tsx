import { useState } from 'react';
import type { Target } from './bridge-desk.tsx';

export type Contact = {
  state: 'new' | 'waiting' | 'expired' | 'verified' | 'disconnected' | 'failed';
  transport?: 'mail'; connection?: string; address?: string; automatic?: boolean;
  name?: string; avatar?: string; greeting?: string; verified?: number; expires?: number;
};
export const names = { dots: 'ChatGPT dots', muse: 'Meta Muse', duet: 'Claude Duet' };
export function Mark({ target, contact }: { target: Target; contact?: Contact }) {
  const [bad, setBad] = useState('');
  return <span className="bridge-mark" data-id={target} data-lit={contact?.state === 'verified'} aria-hidden="true">
    {contact?.avatar && bad !== contact.avatar
      ? <img alt="" src={contact.avatar} onError={() => setBad(contact.avatar ?? '')} />
      : <svg viewBox="0 0 32 32" fill="currentColor">
        {target === 'dots' && <><circle cx="10" cy="11" r="5" /><circle cx="23" cy="12" r="3.5" /><circle cx="17" cy="23" r="5" /></>}
        {target === 'muse' && <path fill="none" stroke="currentColor" strokeWidth="3.2" d="M16 16C10 5 6 7 4 15S7 29 16 16 28 7 29 16 23 27 16 16Z" />}
        {target === 'duet' && Array.from({ length: 12 }, (_, i) => <path key={i} transform={'rotate(' + i*30 + ' 16 16)'} d="M15 16 14 3 17 2 17 16Z" />)}
      </svg>}
  </span>;
}
