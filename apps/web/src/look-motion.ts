// 头像怎么动：呼吸、眨眼、看鼠标、被戳，和五种状态各自的节奏。每个量一根弹簧，状态只改弹簧要去的地方。
import type { LookShape } from '@yuan/shared';
import type { Mood } from './look.tsx';

/** 各种壳平时歪多少度。有 shade 的是悬着的整机，数是脚下那片影子的半宽。 */
export const POSE: Record<LookShape, { tilt: number; shade?: number }> = {
  knobs: { tilt: -7 }, shutter: { tilt: -8 }, antenna: { tilt: 0 }, flap: { tilt: -7 },
  screen: { tilt: -4.5, shade: 25.7 }, finder: { tilt: 0, shade: 29.1 }, terminal: { tilt: 0, shade: 24.9 }, pager: { tilt: 0, shade: 30 },
};
/** 影子离地的那条线，和平时多深。 */
export const SHADE = { y: 91.5, deep: .86 };

export type LookMotion = { setMood: (mood: Mood) => void; stop: () => void };
type Face = Mood | 'shy' | 'wink' | 'dizzy';

const STIFF = 220;
const DAMP = 15;
/** 鼠标进到多近它会看过来、停多久它就自己东张西望。 */
const NEAR = 340;
const STILL_MS = 2600;
/** 高刷屏上也只按 60 帧算。 */
const FRAME_MS = 15;

class Spring {
  v = 0;
  x: number;
  private readonly k: number;
  private readonly d: number;
  constructor(x: number, k: number, d: number) { this.x = x; this.k = STIFF * k; this.d = DAMP * d; }
  to(target: number, dt: number): number {
    this.v += (-this.k * (this.x - target) - this.d * this.v) * dt;
    return this.x += this.v * dt;
  }
}
const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));
/** 眨眼：闭得快，睁得慢。 */
const lid = (p: number) => p < .28 ? 1 - .92 * (p / .28) : p < .42 ? .08 : .08 + .92 * (1 - (1 - (p - .42) / .58) ** 2.2);

/** 让这个头像动起来。shape 是 null 表示主人自己的图：整张一起动，没有脸和零件。 */
export function moveLook(svg: SVGSVGElement, shape: LookShape | null): LookMotion {
  const parts = (name: string) => [...svg.querySelectorAll<SVGElement>(`[data-p="${name}"]`)];
  const [body, face, knobL, knobR, shutter, antenna, pulse, flap, ask, badge, shade, rec, call, markAsk, markDone, star, markStuck] =
    ['body', 'face', 'knob-l', 'knob-r', 'shutter', 'antenna', 'pulse', 'flap', 'ask', 'badge', 'shade', 'rec', 'call', 'mark-ask', 'mark-done', 'star', 'mark-stuck'].map(name => parts(name)[0]);
  const eyes = parts('eye'); const swirls = parts('swirl'); const rays = parts('ray');
  const put = (el: SVGElement | undefined, transform: string) => el?.setAttribute('transform', transform);

  const tilt = shape ? POSE[shape].tilt : 0;
  // 自己的图转多了会露出圆底，幅度收小，绕着中间转。
  const swing = shape ? 1 : .45;
  // 探头的绕着框底转；整机悬着，绕自己转，浮得也更多。
  const pivot = shade ? 66 : shape ? 96 : 60;
  const float = shade ? { y: 2.4, x: 2.6, lift: 5.8, eyeX: 5.2, eyeY: 3.6 } : { y: 1.4, x: 2.2, lift: 6.5, eyeX: 6.2, eyeY: 4.6 };
  const s = {
    x: new Spring(0, .92, 1), y: new Spring(0, .95, 1), lift: new Spring(0, .88, 1.05), turn: new Spring(tilt, .85, .92),
    w: new Spring(1, 1.25, .92), h: new Spring(1, 1.25, .92), lookX: new Spring(0, 1.15, 1.15), lookY: new Spring(0, 1.15, 1.15),
    // 天线、旋钮跟得慢，头停了它们还在晃。
    sway: new Spring(0, .58, .58), press: new Spring(0, .75, .78),
  };
  let mood: Mood = 'idle';
  let pointer = { dx: 0, dy: 0, near: 0, at: -STILL_MS };
  let glance = { x: 0, y: 0, next: performance.now() + 1500 + Math.random() * 2600 };
  let blink = { at: 0, kind: 'blink' as 'blink' | 'double' | 'wink', ms: 0, next: performance.now() + 900 + Math.random() * 2800 };
  let poked = { face: null as Face | null, until: 0, count: 0, at: 0 };
  const phase = Math.random() * Math.PI * 2;
  const side = () => Math.random() > .5 ? 1 : -1;

  const onMove = (e: PointerEvent) => {
    const r = svg.getBoundingClientRect();
    const dx = e.clientX - r.left - r.width / 2; const dy = e.clientY - r.top - r.height / 2;
    const dist = Math.hypot(dx, dy);
    const pull = Math.min(1, dist / 95) / Math.max(dist, 36);
    pointer = { dx: dx * pull, dy: dy * pull, near: dist < NEAR ? (1 - dist / NEAR) ** 1.35 : 0, at: performance.now() };
  };
  const onEnter = () => { s.y.v -= 42; s.w.v += .65; s.h.v -= .65; s.sway.v += side() * 140; };
  const onPoke = () => {
    const now = performance.now(); const way = side();
    const count = now - poked.at < 900 ? poked.count + 1 : 1;
    s.w.v += 2.6; s.h.v -= 2.8; s.y.v += 75; s.turn.v += way * 195 * swing; s.sway.v -= way * 320; s.press.v += 190;
    // 900 毫秒内连戳三下就晕。
    poked = count >= 3 ? { face: 'dizzy', until: now + 1700, count: 0, at: now } : { face: Math.random() > .4 ? 'shy' : 'wink', until: now + 680, count, at: now };
  };

  const showFace = (now: number): Face => {
    if (now < poked.until && poked.face) return poked.face;
    if (mood !== 'idle' && mood !== 'working') return mood;
    if (now >= blink.next) {
      const roll = Math.random();
      const kind = mood === 'idle' && roll < .14 ? 'wink' : roll < .32 ? 'double' : 'blink';
      blink = { at: now, kind, ms: kind === 'wink' ? 320 : kind === 'double' ? 340 : 185, next: now + 2200 + Math.random() * 4000 };
    }
    return blink.kind === 'wink' && now - blink.at < blink.ms ? 'wink' : mood;
  };

  const draw = (now: number, dt: number) => {
    const t = now / 1000 + phase;
    const seen = now - pointer.at < STILL_MS && pointer.near > .08;
    if (!seen && now >= glance.next) {
      const home = Math.random() < .35;
      glance = { x: home ? 0 : (Math.random() * 2 - 1) * .78, y: home ? 0 : (Math.random() * 2 - 1) * .45, next: now + 1800 + Math.random() * 3000 };
    }
    // 待命：慢慢呼吸，看鼠标或者自己张望。
    let x = 0; let y = Math.sin(t * 2) * float.y; let turn = Math.sin(t * 1.45) * 1.3; let lift = 0;
    let puff = Math.sin(t * 2 + Math.PI / 2) * .014;
    let lookX = seen ? pointer.dx : glance.x; let lookY = seen ? pointer.dy : glance.y;
    let sway = Math.sin(t * 2 - .6) * 3.5; let press = 0;
    if (seen) { lift = -pointer.near * float.lift; turn += pointer.dx * 7.5; x = pointer.dx * float.x; }
    if (mood === 'working') {
      y = Math.sin(t * 7.5) * 1.6 - 1.2; turn = Math.sin(t * 3.8) * 3.8;
      lookX = Math.sin(t * 4.4) * .65; lookY = -.1 + Math.cos(t * 8.8) * .15;
      sway = Math.sin(t * 10) * 12; press = Math.sin(t * 7.5) > .55 ? 3.2 : 0;
    } else if (mood === 'waiting') {
      y = Math.sin(t * 1.8) * 1.6; turn = Math.sin(t * 1.6) * 6.5;
      lookX = Math.sin(t * 1.6) * .55; lookY = -.22; sway = Math.sin(t * 1.6 - .8) * 9;
    } else if (mood === 'done') {
      y = -Math.abs(Math.sin(t * 3.4)) * 3.4; turn = Math.sin(t * 3.4) * 5.2; puff = Math.cos(t * 6.8) * .025;
      sway = Math.sin(t * 3.4 - .5) * 11; press = -2.2;
    } else if (mood === 'stuck') {
      const shiver = Math.sin(t * 22) * (Math.sin(t * 1.7) > .68 ? 1.5 : .18);
      x += shiver; y = 2.6 + Math.sin(t * 1.4) * .9; turn = -5.5 + shiver * .8; sway = -16 + shiver * 3;
    }
    const shown = showFace(now);
    if (shown === 'dizzy') { turn += Math.sin(t * 12) * 8; x += Math.cos(t * 12) * 2.2; }

    const angle = s.turn.to(tilt + turn * swing, dt);
    const w = clamp(s.w.to(1 + puff, dt), .72, 1.32); const h = clamp(s.h.to(1 - puff, dt), .72, 1.32);
    const atX = s.x.to(x, dt); const atY = s.y.to(y, dt) + s.lift.to(lift, dt);
    put(body, `translate(${atX.toFixed(2)} ${atY.toFixed(2)}) translate(60 ${pivot}) rotate(${angle.toFixed(2)}) scale(${w.toFixed(3)} ${h.toFixed(3)}) translate(-60 ${-pivot})`);
    if (svg.dataset.face !== shown) svg.dataset.face = shown;

    const swung = s.sway.to(sway, dt); const pressed = s.press.to(press, dt);
    if (badge) put(badge, `translate(0 ${(Math.sin(t * 3.2) * 1.2).toFixed(2)})`);
    if (!shape) return;
    if (shade) {
      // 升高了影子变小变淡，落下来变大变实。
      put(shade, `translate(${(60 + clamp(atX * .72 + (angle - tilt) * .16, -9, 9)).toFixed(2)} ${SHADE.y}) scale(${clamp((1 + atY * .019) * (1 + (w - 1) * .38), .62, 1.24).toFixed(3)} ${clamp(1 + atY * .016, .68, 1.16).toFixed(3)})`);
      shade.setAttribute('opacity', clamp(SHADE.deep * (1 + atY * .026), .36, 1).toFixed(3));
      if (rec) rec.style.opacity = mood === 'working' && Math.sin(t * 6.5) <= 0 ? '.2' : '';
      put(call, `translate(0 ${clamp(pressed * .8, -1.8, 3.2).toFixed(2)})`);
      put(markAsk, `translate(0 ${(Math.sin(t * 3.2) * 2.5).toFixed(2)}) rotate(${(Math.sin(t * 2.2) * 8).toFixed(1)})`);
      put(markDone, `translate(0 ${(Math.sin(t * 3.8) * 1.8).toFixed(2)})`);
      put(star, `translate(10 9) scale(${(.72 + .35 * Math.abs(Math.sin(t * 4.5))).toFixed(2)})`);
      put(markStuck, `translate(${(Math.sin(t * 18) * 1.2).toFixed(2)} 0)`);
    }

    // 眼睛在屏里移，转头时整张脸收窄一点，看着像转过去了。
    const gx = s.lookX.to(clamp(lookX, -1.2, 1.2), dt); const gy = s.lookY.to(clamp(lookY, -1, 1), dt);
    put(face, `translate(${(gx * float.eyeX).toFixed(2)} ${(gy * float.eyeY).toFixed(2)}) rotate(${(gx * 3.5).toFixed(2)}) scale(${(1 - Math.abs(gx) * .065).toFixed(3)} 1)`);
    if (shown === 'idle' || shown === 'working') {
      const p = (now - blink.at) / blink.ms;
      const open = p >= 1 || blink.kind === 'wink' ? 1 : lid(blink.kind === 'double' ? p * 2 % 1 : p);
      eyes.forEach((el, i) => put(el, `translate(0 ${shown === 'working' ? 1.5 : 0}) scale(${(1 - Math.max(0, i === 0 ? gx : -gx) * .1).toFixed(3)} ${(open * (shown === 'working' ? .82 : 1)).toFixed(3)})`));
    }
    if (shown === 'waiting') put(ask, `rotate(${(Math.sin(t * 3.1) * 9).toFixed(2)})`);
    if (shown === 'dizzy') swirls.forEach(el => put(el, `rotate(${(now * .45 % 360).toFixed(1)})`));
    if (mood === 'working') rays.forEach((el, i) => el.setAttribute('opacity', (.55 + .45 * Math.sin(t * 9 - i * 1.1)).toFixed(2)));

    const knob = clamp(swung * .16, -3.5, 3.5); const out = clamp(Math.abs(pressed) * .35, 0, 2.5);
    put(knobL, `translate(${(-out).toFixed(2)} ${knob.toFixed(2)})`); put(knobR, `translate(${out.toFixed(2)} ${(-knob).toFixed(2)})`);
    put(shutter, `translate(0 ${clamp(pressed * .9, -2.5, 4.2).toFixed(2)})`);
    put(antenna, `rotate(${clamp(swung * 1.45 - angle * .35, -24, 24).toFixed(2)} 60 42)`);
    put(flap, `translate(60 36) scale(1 ${(1 + clamp(pressed * .025 + Math.sin(t * 2.4) * .015, -.09, .09)).toFixed(3)}) translate(-60 -36)`);
    if (pulse) {
      const p = t * 1.8 % 1;
      pulse.setAttribute('r', (6 + p * 9).toFixed(2));
      pulse.setAttribute('opacity', mood === 'working' ? ((1 - p) * .75).toFixed(2) : '0');
    }
  };

  let last = performance.now();
  // 切到别的标签页时浏览器自己停；回来的第一帧按一帧算，不把落下的时间一次补完。
  const tick = (now: number) => {
    frame = requestAnimationFrame(tick);
    if (now - last < FRAME_MS) return;
    draw(now, Math.min((now - last) / 1000, .033));
    last = now;
  };
  let frame = requestAnimationFrame(tick);
  window.addEventListener('pointermove', onMove, { passive: true });
  svg.addEventListener('pointerenter', onEnter);
  svg.addEventListener('pointerdown', onPoke);

  return {
    setMood: next => {
      if (next === mood) return;
      mood = next; poked.until = 0;
      if (next === 'done') { s.y.v -= 155; s.w.v -= 1.1; s.h.v += 1.4; s.turn.v += 110 * swing; s.sway.v += 260; }
      else if (next === 'stuck') { s.x.v += 145; s.turn.v -= 120 * swing; s.w.v += 1.2; s.h.v -= 1.2; s.sway.v -= 240; }
      else if (next === 'working') { s.w.v += .9; s.h.v -= .8; s.y.v -= 45; }
      else if (next === 'waiting') { s.turn.v -= 95 * swing; s.y.v -= 30; }
      else s.y.v -= 25;
    },
    stop: () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('pointermove', onMove);
      svg.removeEventListener('pointerenter', onEnter);
      svg.removeEventListener('pointerdown', onPoke);
    },
  };
}
