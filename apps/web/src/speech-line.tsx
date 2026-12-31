import { useEffect, useRef } from 'react';
import type { RefObject } from 'react';
import type { SpeechState } from '@yuan/shared';
import { nextBits } from './speech.ts';
import type { SpeechBit } from './speech.ts';
import { ease, Water } from './speech-water.ts';

/** 听写时盖在输入框上的那一行：字在左，水从右边流过来，新字在水的尽头凝出来。字的位置和落进草稿后一样，停下时不跳。 */
export function SpeechLine({ state, partial, around: [before, after], levelRef }: {
  state: SpeechState; partial: string;
  /** 草稿里这次听写前后的字。 */
  around: [before: string, after: string];
  levelRef: RefObject<number>;
}) {
  const canvas = useRef<HTMLCanvasElement>(null), tail = useRef<HTMLDivElement>(null), text = useRef<HTMLSpanElement>(null), said = useRef<HTMLSpanElement>(null);
  const bits = useRef<SpeechBit[]>([]);
  bits.current = nextBits(bits.current, partial);
  const listening = useRef(false);
  listening.current = state === 'listening';
  useEffect(() => {
    if (!canvas.current || !tail.current || !text.current || !said.current) return;
    const box = tail.current, line = text.current, mark = said.current;
    const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const water = new Water(canvas.current, calm);
    let frame = 0, last = performance.now(), shift = 0, left: number | null = null;
    const tick = (now: number) => {
      const dt = Math.min(50, now - last); last = now;
      // 字比位置长：往左退，露出刚说的那一截。
      const full = line.offsetWidth, room = box.clientWidth - 2 * line.offsetLeft;
      const end = mark.offsetLeft + mark.offsetWidth, over = Math.max(0, end - room), edge = full === 0 ? 0 : box.offsetWidth;
      shift = calm ? over : ease(shift, over, dt, 110);
      left = calm || left === null ? edge : ease(left, edge, dt, 110);
      line.style.translate = `${-shift}px 0`;
      box.toggleAttribute('data-cut', shift > 1);
      box.toggleAttribute('data-more', full > end && full - shift > room + 1);
      water.step(now, dt, levelRef.current, listening.current);
      water.draw(now, left);
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [levelRef]);
  const flat = (words: string) => words.replaceAll('\n', ' ');
  return <div className="speech-line" data-speech={state} aria-hidden="true">
    <canvas ref={canvas} className="speech-water" />
    <div ref={tail} className="speech-tail"><span ref={text} className="speech-text">{flat(before)}<span ref={said} className="speech-said">{bits.current.map(bit =>
      <span key={`${bit.at}:${bit.text}`} className="speech-bit" data-how={bit.how}>{flat(bit.text)}</span>)}</span>{flat(after)}</span></div>
  </div>;
}
