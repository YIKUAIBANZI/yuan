import { useEffect, useRef, useState } from 'react';
import type { Dispatch, RefObject, SetStateAction } from 'react';
import { aroundSpeech, insertSpeech, SpeechInput, speechBridge } from './speech.ts';
import type { SpeechAnchor, SpeechView } from './speech.ts';

export function useSpeech(conversation: string, draft: string, setDraft: Dispatch<SetStateAction<string>>, textarea: RefObject<HTMLTextAreaElement | null>, warn: (message: string) => void) {
  const [view, setView] = useState<SpeechView>({ state: 'idle', partial: '' });
  const input = useRef<SpeechInput | null>(null);
  const latest = useRef({ conversation, draft, setDraft, warn });
  // 音量每 0.1 秒一次，输入框里的水每帧自己来读，不过 React 重渲整个看板。
  const levelRef = useRef(0);
  const anchorRef = useRef<SpeechAnchor>({ draft: '', start: 0, end: 0 });
  // 这次听写的字落进了草稿：回车「说完就发」靠它判断能不能发。
  const landed = useRef(false);
  latest.current = { conversation, draft, setDraft, warn };
  useEffect(() => () => { input.current?.cancel(); input.current = null; }, [conversation]);
  return {
    ...view,
    levelRef,
    /** 草稿里这次听写前后的字：预览按它排，和最后落进去的位置一致。 */
    around: aroundSpeech(draft, anchorRef.current),
    landed: () => landed.current,
    cancel: () => { input.current?.cancel(); input.current = null; },
    toggle: () => {
      if (!input.current) {
        const anchor = { draft: latest.current.draft, start: textarea.current?.selectionStart ?? draft.length, end: textarea.current?.selectionEnd ?? draft.length };
        anchorRef.current = anchor;
        const startedIn = latest.current.conversation;
        landed.current = false;
        input.current = new SpeechInput(window, speechBridge(), {
          changed: next => {
            setView(next);
            if (next.state !== 'listening') levelRef.current = 0;
            if (next.state === 'idle') input.current = null;
          },
          level: value => { levelRef.current = value; },
          final: text => {
            if (latest.current.conversation !== startedIn) return;
            latest.current.setDraft(current => insertSpeech(current, text, anchor));
            landed.current = true;
            textarea.current?.focus({ preventScroll: true });
          },
          error: message => latest.current.warn(message),
        });
        latest.current.warn('');
      }
      input.current.toggle();
    },
  };
}
