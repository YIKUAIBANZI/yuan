// 头像播放器：SVG 分层和整张图片都能动。预览网页、动图、放进别的网页，用的都是这一份。
/* global document, window, performance, requestAnimationFrame, cancelAnimationFrame, Image, DOMParser */

/** 现成动作。位移的单位是画面短边的百分之一，角度是度，缩放和张合的 1 是原样。 */
export const PRESETS = {
  breathe: { ms: 3200, move: { 'body.y': { wave: 0.7, times: 1 }, 'body.breath': { wave: 1, times: 1, phase: 0.25 } } },
  sway: { ms: 3200, move: { 'body.bend': { wave: 1.8, times: 1 }, 'body.breath': { wave: 0.8, times: 2 } } },
  blink: { ms: 240, move: { 'eyes.open': [[0, 1], [70, 0], [150, 0], [240, 1]] } },
  wink: { ms: 1150, face: 'wink', move: { 'eye-r.open': [[0, 1], [80, 0], [950, 0], [1150, 1]], 'head.turn': [[0, 0], [220, 4], [900, 4], [1150, 0]] } },
  nod: { ms: 1000, move: { 'head.y': [[0, 0], [180, 2.6], [420, -0.6], [640, 2], [1000, 0]] } },
  shake: { ms: 1100, move: { 'head.x': { wave: 1.6, times: 3 }, 'head.turn': { wave: 2, times: 3 } } },
  tilt: { ms: 1500, move: { 'head.turn': [[0, 0], [260, 6], [1150, 6], [1500, 0]] } },
  jump: { ms: 900, move: {
    'body.y': [[0, 0], [150, 0], [400, -6], [620, 0], [900, 0]],
    'body.sy': [[0, 1], [150, 0.92], [330, 1.03], [620, 1], [700, 0.95], [900, 1]],
    'body.sx': [[0, 1], [150, 1.05], [330, 0.97], [620, 1], [700, 1.04], [900, 1]] } },
  poke: { ms: 620, move: {
    'body.sy': [[0, 1], [90, 0.91], [230, 1.05], [390, 0.98], [620, 1]],
    'body.sx': [[0, 1], [90, 1.06], [230, 0.97], [390, 1.01], [620, 1]] } },
  dizzy: { ms: 1800, face: 'dizzy', move: { 'body.x': { wave: 2.1, times: 4 }, 'body.turn': { wave: 1.4, times: 4 }, 'swirl.turn': { spin: -1.5 } } },
  tremble: { ms: 800, move: { 'body.x': { wave: 0.8, times: 9 } } },
  talk: { ms: 1200, move: { 'mouth.open': [[0, 0], [90, 1], [210, 0.3], [330, 0.8], [450, 0], [600, 0], [690, 0.7], [820, 1], [960, 0.2], [1050, 0], [1200, 0]], 'head.y': { wave: 0.4, times: 2 } } },
};
export const CHANNELS = ['x', 'y', 'turn', 'sx', 'sy', 'opacity', 'open', 'bend', 'breath'];
const SCALE = new Set(['sx', 'sy', 'opacity', 'open']);
const TRIGGER = /^(?:always|hover|manual|poke(?: x([2-9]))?|every ([\d.]+)-([\d.]+)s|state ([\w-]+))$/;

/** 把 use 展开成完整动作；写错的地方一次报全，免得改一处跑一遍。 */
export function resolve(spec) {
  const wrong = [];
  const actions = {};
  for (const [name, raw] of Object.entries(spec.actions ?? {})) {
    const base = raw.use === undefined ? {} : PRESETS[raw.use];
    if (!base) { wrong.push(`动作 ${name}：没有叫 ${raw.use} 的现成动作，有 ${Object.keys(PRESETS).join('、')}`); continue; }
    const a = { ...base, ...raw, move: { ...base.move, ...raw.move } };
    if (!(a.ms > 0)) wrong.push(`动作 ${name}：缺 ms（一遍多少毫秒）`);
    for (const [key, track] of Object.entries(a.move)) {
      if (!/^[\w-]+\.\w+$/.test(key) || !CHANNELS.includes(key.split('.')[1])) wrong.push(`动作 ${name}：${key} 不认识，要写成「部件.${CHANNELS.join('|')}」`);
      const keys = Array.isArray(track) && track.length > 0 && track.every((k, i) => Array.isArray(k) && k.length === 2 && k.every(Number.isFinite) && (!i || k[0] > track[i - 1][0]));
      if (!keys && !Number.isFinite(track) && !Number.isFinite(track?.wave) && !Number.isFinite(track?.spin)) wrong.push(`动作 ${name}：${key} 要写成 [[毫秒,值],…]（时间递增）、{"wave":幅度,"times":几个来回} 或 {"spin":圈数}`);
    }
    actions[name] = a;
  }
  if (!Object.keys(spec.actions ?? {}).length) wrong.push('actions 是空的，至少要一个动作');
  for (const [name, when] of Object.entries(spec.triggers ?? {})) {
    if (!spec.actions?.[name]) wrong.push(`triggers 里的 ${name} 在 actions 里没有`);
    if (!TRIGGER.test(when)) wrong.push(`${name} 的触发「${when}」不认识，能写 always、poke、poke x3、hover、every 2-6s、state 名字、manual`);
  }
  if (!spec.svg && !spec.image?.base) wrong.push('svg 和 image.base 至少要有一个');
  if (wrong.length) throw new Error(`motion.json 有 ${wrong.length} 处不对：\n- ${wrong.join('\n- ')}`);
  return { ...spec, actions, triggers: { ...Object.fromEntries(Object.keys(actions).map((n) => [n, 'manual'])), ...spec.triggers } };
}

const ease = (p) => (1 - Math.cos(Math.PI * p)) / 2;
/** 一条轨道在 t 毫秒时的值。loop 的动作首尾本来就接得上；只演一遍的，两头要收住，不然会跳一下。 */
export function trackAt(track, t, ms, loop, rest) {
  if (Number.isFinite(track)) return track;
  if (Array.isArray(track)) {
    const i = track.findIndex((k) => k[0] > t);
    if (i === 0) return track[0][1];
    if (i < 0) return track.at(-1)[1];
    const [[t0, a], [t1, b]] = [track[i - 1], track[i]];
    return a + (b - a) * ease((t - t0) / (t1 - t0));
  }
  if (track.spin !== undefined) return rest + 360 * track.spin * t / ms;
  const edge = Math.min(180, ms / 4);
  const hold = loop ? 1 : ease(Math.min(1, t / edge, (ms - t) / edge));
  return rest + track.wave * hold * Math.sin(2 * Math.PI * ((track.times ?? 1) * t / ms + (track.phase ?? 0)));
}

/** 几个动作叠在一起时，每个部件该在哪。位移相加，缩放和张合相乘。 */
export function poseAt(actions, layers) {
  const ch = {}; let face = 'idle';
  for (const { name, t, loop } of layers) {
    const a = actions[name];
    const at = loop ? t % a.ms : t;
    if (!loop && at > a.ms) continue;
    if (a.face) face = Array.isArray(a.face) ? (a.face.findLast((k) => k[0] <= at) ?? a.face[0])[1] : a.face;
    for (const [key, track] of Object.entries(a.move)) {
      const scale = SCALE.has(key.split('.')[1]) && key !== 'mouth.open';
      const v = trackAt(track, at, a.ms, loop, scale ? 1 : 0);
      ch[key] = scale ? (ch[key] ?? 1) * v : (ch[key] ?? 0) + v;
    }
  }
  return { face, ch };
}

// 整张图片在显卡里弯：每个像素倒着算回它在原图的哪一点，没有切块就没有接缝。
const FRAG = `#version 300 es
precision highp float;
in vec2 uv; out vec4 color;
uniform sampler2D uBase, uClosed, uMouthTex;
uniform vec2 uSize, uMove, uScale, uPivot, uOpen, uNeck;
uniform vec4 uView, uHold, uEye[2], uMouth, uPart[4], uPartMove[4];
uniform vec2 uPartPivot[4];
uniform vec3 uHead;
uniform float uTurn, uBend, uLift, uPuff, uHasClosed, uMouthOn;
vec2 spin(vec2 p, float a) { float c = cos(a), s = sin(a); return vec2(c * p.x + s * p.y, c * p.y - s * p.x); }
float inBox(vec2 p, vec4 b, vec2 grow) { return 1. - smoothstep(.72, 1., length((p - b.xy - b.zw * .5) / (b.zw * .5 * grow))); }
// 先取样再判断在不在图里：放进分支里取，边界上会取到整张图的平均色，画出一圈框。
vec4 pick(sampler2D s, vec2 p) { vec2 q = p / uSize; vec4 c = texture(s, q); return q.x < 0. || q.y < 0. || q.x > 1. || q.y > 1. ? vec4(0.) : c; }
// 举在头旁边的手不跟着头转；框外留一段慢慢过渡，不然挨着的头发会断开。
float held(vec2 p) {
  float m = uSize.y * .06; vec2 a = smoothstep(uHold.xy - m, uHold.xy, p), b = 1. - smoothstep(uHold.xy + uHold.zw, uHold.xy + uHold.zw + m, p);
  return uHold.z > 0. ? a.x * a.y * b.x * b.y : 0.;
}
void main() {
  vec2 p = uView.xy + uv * uView.zw;
  p = uPivot + spin(p - uPivot - uMove, uTurn) / uScale;
  float H = uSize.y, up = clamp((uPivot.y - p.y) / H, 0., 1.5);
  p.x -= uBend * pow(up, 1.5);
  p.x = uPivot.x + (p.x - uPivot.x) / (1. + uPuff * exp(-pow((up - .32) / .16, 2.)));
  p.y += uLift * smoothstep(0., .55, up);
  p = mix(p, uNeck + spin(p - uNeck - uHead.xy, uHead.z), smoothstep(uNeck.y + H * .07, uNeck.y - H * .07, p.y) * (1. - held(p)));
  for (int i = 0; i < 4; i++) if (uPart[i].z > 0.) {
    float w = inBox(p, uPart[i], vec2(1.25));
    p = mix(p, uPartPivot[i] + spin(p - uPartPivot[i] - uPartMove[i].xy, uPartMove[i].z), w);
  }
  vec4 c;
  if (uHasClosed < .5) for (int i = 0; i < 2; i++) if (uEye[i].z > 0. && uOpen[i] < .99) {
    // 没有闭眼图：把眼睛这一块往下眼皮压扁。只压到半眯，再压会把盖着眼睛的刘海一起扯坏。
    float o = max(uOpen[i], .3), line = uEye[i].y + uEye[i].w * .68, d = p.y - line;
    float a = d < 0. ? uEye[i].w * .68 : uEye[i].w * .32, far = a + uEye[i].w * .5, t = abs(d);
    float s = t < a * o ? t / o : a + (t - a * o) * (far - a) / (far - a * o);
    p.y = mix(p.y, line + sign(d) * s, inBox(p, uEye[i], vec2(1.35, 2.)));
  }
  c = pick(uBase, p);
  if (uHasClosed > .5) for (int i = 0; i < 2; i++) if (uEye[i].z > 0. && uOpen[i] < .5) c = mix(c, pick(uClosed, p), inBox(p, uEye[i], vec2(1.5)));
  if (uMouthOn > .5) c = mix(c, pick(uMouthTex, p), inBox(p, uMouth, vec2(1.5)));
  color = c;
}`;
const VERT = `#version 300 es
out vec2 uv; void main() { uv = vec2(gl_VertexID & 1, gl_VertexID >> 1); gl_Position = vec4(uv.x * 2. - 1., 1. - uv.y * 2., 0., 1.); }`;

const load = (src) => new Promise((ok, no) => { const i = new Image(); i.onload = () => ok(i); i.onerror = () => no(new Error(`图读不出来：${src.slice(0, 80)}`)); i.src = src; });
const rad = (d) => d * Math.PI / 180;

async function picture(image, view, unit, cut, canvas) {
  const gl = canvas.getContext('webgl2', { preserveDrawingBuffer: true });
  if (!gl) throw new Error('这个浏览器没有 WebGL2，图片类头像动不了');
  const prog = gl.createProgram();
  for (const [type, src] of [[gl.VERTEX_SHADER, VERT], [gl.FRAGMENT_SHADER, FRAG]]) {
    const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
    gl.attachShader(prog, s);
  }
  gl.linkProgram(prog); gl.useProgram(prog);
  const at = (n) => gl.getUniformLocation(prog, n);
  const texture = async (src) => {
    const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t);
    const img = await load(src);
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  };
  const poses = { idle: await texture(image.base) };
  for (const [n, src] of Object.entries(image.poses ?? {})) poses[n] = await texture(src);
  const closed = image.eyesClosed && await texture(image.eyesClosed);
  const mouths = await Promise.all([image.mouthOpen ?? []].flat().map(texture));
  const [W, H] = image.size;
  const eyes = [...image.eyes ?? []].sort((a, b) => a[0] - b[0]);
  const parts = Object.entries(image.parts ?? {});
  const neck = image.neck ?? [W / 2, H * 0.45];
  const f4 = (name, list, n) => gl.uniform4fv(at(name), Array.from({ length: n }, (_, i) => list[i] ?? [0, 0, 0, 0]).flat());
  gl.uniform4fv(at('uView'), view); gl.uniform2f(at('uSize'), W, H); gl.uniform2fv(at('uNeck'), neck);
  f4('uHold', [image.hold ?? [0, 0, 0, 0]], 1); f4('uEye', eyes, 2); f4('uMouth', [image.mouth ?? [0, 0, 0, 0]], 1); f4('uPart', parts.map(([, p]) => p.box), 4);
  gl.uniform2fv(at('uPartPivot'), Array.from({ length: 4 }, (_, i) => parts[i]?.[1].pivot ?? [0, 0]).flat());
  gl.uniform1i(at('uBase'), 0); gl.uniform1i(at('uClosed'), 1); gl.uniform1i(at('uMouthTex'), 2);
  gl.uniform1f(at('uHasClosed'), closed ? 1 : 0);
  const use = (unit_, t) => { if (t) { gl.activeTexture(gl.TEXTURE0 + unit_); gl.bindTexture(gl.TEXTURE_2D, t); } };
  use(1, closed);
  const eyeRow = eyes.length ? eyes[0][1] + eyes[0][3] / 2 : H * 0.3;

  return ({ face, ch }) => {
    const v = (key) => (ch[key] ?? 0) * unit;
    const s = (key) => ch[key] ?? 1;
    let x = v('body.x'), y = v('body.y'), turn = ch['body.turn'] ?? 0;
    let bend = v('body.bend'), lift = (ch['body.breath'] ?? 0) * unit * 0.45;
    // 下半身被裁掉的图不能整个挪，一挪就露出切口：底边钉住，改成上身弯和伸。
    if (cut) { bend += x + Math.tan(rad(turn)) * H * 0.7; lift -= y; x = 0; y = 0; turn = 0; }
    const known = poses[face] ? face : 'idle';
    use(0, poses[known]);
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.uniform2f(at('uPivot'), W / 2, H); gl.uniform2f(at('uMove'), x, y); gl.uniform1f(at('uTurn'), rad(turn));
    gl.uniform2f(at('uScale'), s('body.sx'), s('body.sy'));
    gl.uniform1f(at('uBend'), bend); gl.uniform1f(at('uLift'), lift); gl.uniform1f(at('uPuff'), (ch['body.breath'] ?? 0) * 0.009);
    const head = [v('head.x'), v('head.y'), rad(ch['head.turn'] ?? 0)];
    gl.uniform3fv(at('uHead'), head);
    f4('uPartMove', parts.map(([n]) => [v(`${n}.x`), v(`${n}.y`), rad(ch[`${n}.turn`] ?? 0), 0]), 4);
    // 换成别的整张姿势时，嘴眼的位置对不上，补丁不贴。
    const own = known === 'idle';
    gl.uniform2f(at('uOpen'), own ? s('eyes.open') * s('eye-l.open') : 1, own ? s('eyes.open') * s('eye-r.open') : 1);
    const talk = Math.min(1, ch['mouth.open'] ?? 0);
    const level = Math.ceil(talk * mouths.length - 0.35);
    if (level > 0) use(2, mouths[level - 1]);
    gl.uniform1f(at('uMouthOn'), own && level > 0 ? 1 : 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    // 盖在图上的 SVG（星星、卷卷眼）跟着脸走。
    const up = (H - eyeRow) / H; const reach = Math.min(1, up / 0.55);
    const sway = bend * up ** 1.5;
    return `translate(${x} ${y}) rotate(${turn} ${W / 2} ${H}) translate(${W / 2} ${H}) scale(${s('body.sx')} ${s('body.sy')}) translate(${-W / 2} ${-H}) translate(${sway} ${-lift * reach * reach * (3 - 2 * reach)}) translate(${head[0]} ${head[1]}) rotate(${ch['head.turn'] ?? 0} ${neck.join(' ')})`;
  };
}

function drawing(svg, unit, hasImage) {
  const named = new Map();
  for (const el of svg.querySelectorAll('[data-part]')) for (const n of el.dataset.part.split(' ')) named.set(n, [...named.get(n) ?? [], el]);
  const pivots = new Map([...svg.querySelectorAll('[data-part]')].map((el) => {
    if (el.dataset.pivot) return [el, el.dataset.pivot.split(/[ ,]+/).map(Number)];
    const b = el.getBBox();
    return [el, [b.x + b.width / 2, el.dataset.part === 'body' ? b.y + b.height : b.y + b.height / 2]];
  }));
  // 画里自带的位置和透明度要留着，动作叠在它上面。
  const own = new Map([...pivots.keys()].map((el) => [el, { at: el.getAttribute('transform') ?? '', opacity: Number(el.getAttribute('opacity') ?? 1) }]));
  const faces = [...svg.querySelectorAll('[data-face]')];
  const drawn = new Set(faces.flatMap((el) => el.dataset.face.split(' ')));
  return ({ face, ch }) => {
    // 没画这张脸就留着平时那张，不能整张脸不见。
    const shown = drawn.has(face) || hasImage ? face : 'idle';
    for (const el of faces) el.style.display = el.dataset.face.split(' ').includes(shown) ? '' : 'none';
    const sum = new Map();
    for (const [key, val] of Object.entries(ch)) {
      const [part, channel] = key.split('.');
      const twin = part.startsWith('eye-') && !named.has(part) ? [] : named.get(part);
      // 简单形象常常没有单独的头，点头歪头就整个身子一起。
      for (const el of twin ?? (part === 'head' && !hasImage ? named.get('body') : undefined) ?? []) {
        const s = sum.get(el) ?? { x: 0, y: 0, turn: 0, bend: 0, breath: 0, sx: 1, sy: 1, opacity: 1, open: 1 };
        s[channel] = SCALE.has(channel) ? s[channel] * val : s[channel] + val;
        sum.set(el, s);
      }
    }
    for (const [el, [px, py]] of pivots) {
      const s = sum.get(el);
      const { at, opacity } = own.get(el);
      if (!s) { el.setAttribute('transform', at); el.setAttribute('opacity', opacity); continue; }
      const sy = s.sy * Math.max(0.08, s.open) * (1 + s.breath * 0.012);
      el.setAttribute('transform', `${at} translate(${s.x * unit} ${s.y * unit}) translate(${px} ${py}) rotate(${s.turn}) skewX(${-s.bend}) scale(${s.sx * (1 - s.breath * 0.008)} ${sy}) translate(${-px} ${-py})`);
      el.setAttribute('opacity', opacity * s.opacity);
    }
  };
}

/** 只在这张图最底下一行有像素时算「下半身被裁掉」。 */
function cutAtBottom(img) {
  const c = document.createElement('canvas'); c.width = 200; c.height = 1;
  const g = c.getContext('2d'); g.drawImage(img, 0, img.height - 2, img.width, 2, 0, 0, 200, 1);
  const d = g.getImageData(0, 0, 200, 1).data; let n = 0;
  for (let i = 3; i < d.length; i += 4) if (d[i] > 200) n++;
  return n > 20;
}

/**
 * 把头像放进 host。motion 是 motion.json 的内容，里面的 svg 是 SVG 源码，图片是能打开的地址。
 * 返回 play(动作名)、setState(状态名或 null)、still(几层动作)、stop()。
 */
export async function mount(host, motion, { live = true } = {}) {
  const spec = resolve(motion);
  const { actions, triggers } = spec;
  const stage = document.createElement('div');
  stage.style.cssText = 'position:relative;width:100%;cursor:pointer;touch-action:manipulation;-webkit-tap-highlight-color:transparent';
  let art, view, cut = false; let image = spec.image;
  if (spec.svg) {
    art = document.importNode(new DOMParser().parseFromString(spec.svg, 'image/svg+xml').documentElement, true);
    if (art.nodeName !== 'svg') throw new Error('svg 的内容解析不了');
    view = art.viewBox.baseVal && [art.viewBox.baseVal.x, art.viewBox.baseVal.y, art.viewBox.baseVal.width, art.viewBox.baseVal.height];
  }
  if (image) {
    const img = await load(image.base);
    image = { ...image, size: [img.naturalWidth, img.naturalHeight] };
    cut = image.cut ?? cutAtBottom(img);
    const pad = (spec.pad ?? 10) / 100 * Math.min(...image.size);
    view = [-pad, -pad, image.size[0] + pad * 2, image.size[1] + pad * (cut ? 1 : 2)];
  }
  if (!view?.[2]) throw new Error('svg 要写 viewBox');
  stage.style.aspectRatio = `${view[2]} / ${view[3]}`;
  host.replaceChildren(stage);
  const unit = Math.min(view[2], view[3]) / 100;
  const px = Math.round(Math.max(stage.clientWidth, 64) * (window.devicePixelRatio || 1));
  let paint, follow, group;
  if (image) {
    const canvas = document.createElement('canvas');
    canvas.width = px; canvas.height = Math.round(px * view[3] / view[2]);
    canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%';
    stage.append(canvas); paint = await picture(image, view, unit, cut, canvas);
  }
  if (art) {
    art.setAttribute('viewBox', view.join(' ')); art.removeAttribute('width'); art.removeAttribute('height');
    art.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;overflow:visible';
    if (image) { group = document.createElementNS('http://www.w3.org/2000/svg', 'g'); group.append(...art.childNodes); art.append(group); }
    stage.append(art); follow = drawing(art, unit, Boolean(image));
  }
  const draw = (layers) => { const p = poseAt(actions, layers); const moved = paint?.(p); if (group) group.setAttribute('transform', moved); follow?.(p); };

  const by = (test) => Object.keys(actions).filter((n) => test(TRIGGER.exec(triggers[n]), triggers[n]));
  const always = by((_, w) => w === 'always');
  const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const now = () => performance.now();
  const wait = (n) => { const [, , a, b] = TRIGGER.exec(triggers[n]); return (Number(a) + Math.random() * (b - a)) * 1000; };
  const every = by((m) => m[2]).map((name) => ({ name, next: now() + wait(name) }));
  let main = null, state = null, raf = 0, pokes = 0, last = 0, turn = 0;
  const play = (name) => { if (!actions[name]) throw new Error(`没有动作 ${name}`); main = { name, at: now() }; };
  const poke = () => {
    const t = now(); pokes = t - last < 900 ? pokes + 1 : 1; last = t;
    const most = by((m) => Number(m[1]) === pokes);
    if (most.length) { play(most[0]); pokes = 0; return; }
    const one = by((_, w) => w === 'poke'); if (one.length) play(one[turn++ % one.length]);
  };
  const hover = () => { const [n] = by((_, w) => w === 'hover'); if (n && !main) play(n); };
  const tick = () => {
    const t = now();
    const layers = calm ? [] : always.map((name) => ({ name, t, loop: true }));
    const held = state && by((m) => m[4] === state)[0];
    if (main && t - main.at > actions[main.name].ms) main = null;
    if (main) layers.push({ name: main.name, t: t - main.at });
    else if (held) layers.push({ name: held, t: t - state0, loop: true });
    // 自己冒出来的小动作只在闲着时冒，不和别人触发的抢脸。
    for (const e of every) {
      if (t < e.next || calm) continue;
      if (e.at === undefined) { if (main || held || every.some((o) => o !== e && o.at !== undefined)) { e.next = t + 600; continue; } e.at = t; }
      if (t - e.at > actions[e.name].ms) { e.at = undefined; e.next = t + wait(e.name); } else layers.push({ name: e.name, t: t - e.at });
    }
    draw(layers); raf = requestAnimationFrame(tick);
  };
  let state0 = 0;
  draw([]);
  if (live) { stage.addEventListener('click', poke); stage.addEventListener('pointerenter', hover); tick(); }
  return { play, setState: (s) => { state = s; state0 = now(); }, still: draw, stop: () => { cancelAnimationFrame(raf); host.replaceChildren(); }, cut, spec };
}
