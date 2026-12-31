/** 听写时输入框里那股水：声音从右端进来，往左流；没声时三股并成一条细线，越大声分得越开、越粗、越深。 */
const SPEED = 200, HISTORY = 6000, AMP = 21, LOUD = .25;
const STRANDS = [{ len: 132, spread: 1.9, alpha: .34, amp: 1.06 }, { len: 96, spread: -1.5, alpha: .55, amp: .92 }, { len: 112, spread: 0, alpha: .95, amp: 1 }];
const clamp = (x: number) => Math.max(0, Math.min(1, x));
const at = <T,>(list: T[], i: number) => list[i] as T;
const smooth = (x: number) => { const v = clamp(x); return v * v * (3 - 2 * v); };
/** 朝目标靠一步：tau 毫秒走完约三分之二，和帧率无关。 */
export const ease = (from: number, to: number, dt: number, tau: number) => from + (to - from) * (1 - Math.exp(-dt / tau));

type Rgb = [number, number, number];
/** 主题色可能是 oklch、color-mix：画一个点再读回来，什么写法都认得。 */
function rgbOf(css: string): Rgb {
  const c = document.createElement('canvas').getContext('2d') as CanvasRenderingContext2D;
  c.fillStyle = css; c.fillRect(0, 0, 1, 1);
  return [...c.getImageData(0, 0, 1, 1).data.slice(0, 3)] as Rgb;
}

export class Water {
  private env = 0;
  private soft = 0;
  private flow = 0;
  private quiet = 0;
  private spoke = false;
  private past: [when: number, level: number][] = [];
  private canvas: HTMLCanvasElement;
  private calm: boolean;
  private base: Rgb;
  private deep: Rgb;
  /** 颜色取自画布自己的 color（浅）和 outline-color（大声时的深色）。 */
  constructor(canvas: HTMLCanvasElement, calm: boolean) {
    this.canvas = canvas; this.calm = calm;
    const style = getComputedStyle(canvas);
    this.base = rgbOf(style.color); this.deep = rgbOf(style.outlineColor);
  }

  /** level 是壳报的音量，0.1 秒才来一次：涨得快、落得慢地补平，再记下来跟着水往左走。 */
  step(now: number, dt: number, level: number, listening: boolean) {
    const heard = listening ? level : 0;
    if (heard > LOUD) { this.spoke = true; this.quiet = 0; } else this.quiet += dt;
    this.env = ease(this.env, heard, dt, heard > this.env ? 45 : 170);
    this.soft = ease(this.soft, this.env, dt, 55);
    // 说过话又静了：快自动停了，水先淡下去。
    const target = !listening ? .3 : this.spoke ? 1 - .55 * smooth((this.quiet - 900) / 1100) : 1;
    this.flow = ease(this.flow, target, dt, listening ? 220 : 130);
    this.past.push([now, this.soft]);
    while (at(this.past, 0)[0] < now - HISTORY) this.past.shift();
  }

  private heardAt(when: number) {
    const { past } = this;
    if (when < at(past, 0)[0]) return 0;
    let lo = 0, hi = past.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (at(past, mid)[0] <= when) lo = mid; else hi = mid - 1; }
    const a = at(past, lo), b = past[lo + 1];
    return b ? a[1] + (b[1] - a[1]) * (when - a[0]) / (b[0] - a[0]) : a[1];
  }

  /** 从 left 画到右边。减弱动态时不起浪，只是一条随音量变粗的线。 */
  draw(now: number, left: number) {
    const w = this.canvas.clientWidth, h = this.canvas.clientHeight, dpr = devicePixelRatio;
    const W = Math.round(w * dpr), H = Math.round(h * dpr);
    if (this.canvas.width !== W || this.canvas.height !== H) { this.canvas.width = W; this.canvas.height = H; }
    const c = this.canvas.getContext('2d') as CanvasRenderingContext2D;
    c.setTransform(dpr, 0, 0, dpr, 0, 0); c.clearRect(0, 0, w, h);
    const span = w - left;
    if (span < 8) return;
    const n = Math.max(8, Math.round(span / 3)), drift = now / 1000 * SPEED;
    const xs = Array.from({ length: n + 1 }, (_, i) => left + span * i / n);
    const loud = xs.map(x => this.calm ? this.env : this.heardAt(now - (w - x) / SPEED * 1000) * (1 - .3 * (w - x) / span));
    const edge = Math.min(.45, 40 / span);
    for (const s of STRANDS) {
      const mid = xs.map((x, i) => {
        const l = at(loud, i), p = Math.PI * 2 * (x + drift) / s.len + s.spread * smooth(l * 2.2);
        return h / 2 + (this.calm ? 0 : (1.1 + AMP * l * s.amp) * (.78 * Math.sin(p) + .3 * Math.sin(p * 1.83 + 1)));
      });
      const half = loud.map(l => this.calm ? .8 + 3 * l : .65 + 1.05 * l);
      c.beginPath();
      for (let i = 0; i <= n; i++) c.lineTo(at(xs, i), at(mid, i) - at(half, i));
      for (let i = n; i >= 0; i--) c.lineTo(at(xs, i), at(mid, i) + at(half, i));
      c.closePath();
      const ink = c.createLinearGradient(left, 0, w, 0);
      for (let i = 0; i <= 24; i++) {
        const u = i / 24, l = at(loud, Math.round(u * n)), k = smooth(l * 1.1);
        const alpha = this.flow * smooth(u / edge) * smooth((1 - u) / (edge * .5)) * s.alpha * (.62 + .38 * smooth(l * 2));
        ink.addColorStop(u, `rgba(${this.base.map((v, j) => Math.round(v + (at(this.deep, j) - v) * k)).join(',')},${alpha.toFixed(3)})`);
      }
      c.fillStyle = ink; c.fill();
    }
  }
}
