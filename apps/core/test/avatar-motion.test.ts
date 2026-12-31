import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { expect, it } from 'vitest';
import { BUILTIN_SKILLS, listSkills } from '../src/agent/skills.ts';

const dir = join(BUILTIN_SKILLS, 'avatar-motion');
type Layer = { name: string; t: number; loop?: boolean };
type Pose = { face: string; ch: Record<string, number> };
type Spec = { name?: string; svg?: string; image?: Record<string, unknown>; actions: Record<string, Record<string, unknown>>; triggers?: Record<string, string> };
const { resolve, poseAt } = await import(join(dir, 'player.js')) as { resolve: (s: Spec) => Spec; poseAt: (a: Spec['actions'], l: Layer[]) => Pose };
const { animatedPng, previewHtml, readMotion } = await import(join(dir, 'avatar.mjs')) as {
  animatedPng: (frames: Buffer[], ms: number) => Buffer; previewHtml: (s: Spec) => string; readMotion: (p: string) => { spec: Spec; notes: string[] } };
const files = readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((f) => /\.\w+$/.test(f));

it('元列得出这个技能，说明里有图、有动作、有触发情况', () => {
  const found = listSkills(mkdtempSync(join(tmpdir(), 'avatar-skill-'))).find((s) => s.name === '头像动画设计');
  expect(found).toMatchObject({ builtin: true, path: dir });
  expect(found?.description).toMatch(/头像.*动漫.*动起来.*触发/);
});

it('每一步都标了要不要生图，提到的文件都在，没有本机路径和邮箱', () => {
  const skill = readFileSync(join(dir, 'SKILL.md'), 'utf8');
  const steps = skill.split('## 步骤')[1]?.split('\n\n')[0]?.split('\n').filter((l) => l.startsWith('| ')).slice(2) ?? [];
  expect(steps.length).toBeGreaterThan(5);
  for (const s of steps) expect(s.split('|')[2]).toMatch(/^ (不用生图|\*\*要生图\*\*) $/);
  for (const f of files) {
    const text = readFileSync(join(dir, f), 'utf8');
    expect(text, f).not.toMatch(/\/Users\/|yuan-data|[\w.]+@[\w-]+\.\w+/);
    if (f.endsWith('.md')) for (const [, name] of text.matchAll(/`((?:examples\/[\w/.]+)|(?:simple|anime|motion)\.md)`/g)) expect(existsSync(join(dir, name as string)), `${f} 提到的 ${name}`).toBe(true);
  }
});

it('元头像：平时睁眼，戳三下换成卷卷眼并且在晃，演完回到平时那张脸', () => {
  const { spec, notes } = readMotion(join(dir, 'examples/yuan/motion.json'));
  expect(notes).toEqual([]);
  const { actions, triggers } = resolve(spec);
  expect(triggers?.dizzy).toBe('poke x3');
  const at = (t: number) => poseAt(actions, [{ name: 'dizzy', t }]);
  expect(at(-0).ch['body.x']).toBeCloseTo(0);
  const xs = Array.from({ length: 40 }, (_, i) => at(i * 45).ch['body.x'] ?? 0);
  expect(at(900).face).toBe('dizzy');
  expect(Math.max(...xs)).toBeGreaterThan(1.5); expect(Math.min(...xs)).toBeLessThan(-1.5);
  expect(at(900).ch['swirl.turn']).not.toBe(at(500).ch['swirl.turn']);
  expect(at(actions.dizzy?.ms as number).ch['body.x']).toBeCloseTo(0);
  expect(at(5000)).toEqual({ face: 'idle', ch: {} });
});

it('元头像的单眼眨停得住，挤眼、微笑、晕没有嘴和腮红', () => {
  const { spec } = readMotion(join(dir, 'examples/yuan/motion.json'));
  expect(resolve(spec).actions.wink?.ms).toBeGreaterThan(900);
  expect(spec.svg).not.toMatch(/blush|mouth|#F4ADC6/i);
});

it('自己设计的动作：在现成的上面改几条，按写的时间换姿势', () => {
  const { actions, triggers } = resolve({ svg: '<svg/>', actions: { 晕: { use: 'dizzy', ms: 3000 }, 挥手: { ms: 600, face: [[0, 'up'], [200, 'left'], [400, 'up']], move: { 'body.sy': [[0, 1], [100, 0.95], [600, 1]] } } }, triggers: { 晕: 'poke' } });
  expect(actions.晕).toMatchObject({ ms: 3000, face: 'dizzy' });
  expect(triggers).toEqual({ 晕: 'poke', 挥手: 'manual' });
  expect([100, 300, 500].map((t) => poseAt(actions, [{ name: '挥手', t }]).face)).toEqual(['up', 'left', 'up']);
  expect(poseAt(actions, [{ name: '挥手', t: 100 }]).ch['body.sy']).toBeCloseTo(0.95);
});

it('动作单写错了，一次把每处错都说出来', () => {
  const bad = () => resolve({ svg: '<svg/>', actions: { a: { use: '没有的' }, b: { ms: 500, move: { 'body.fly': 3, 'body.x': [[200, 1], [100, 0]] } } }, triggers: { b: '戳', c: 'poke' } });
  for (const part of ['没有叫 没有的', 'body.fly 不认识', 'body.x 要写成', '「戳」不认识', 'c 在 actions 里没有']) expect(bad).toThrow(part);
});

it('一张动漫图没有闭眼图和张嘴图：照样能做，但会提醒哪几个动作做不到位', () => {
  const at = mkdtempSync(join(tmpdir(), 'avatar-one-'));
  writeFileSync(join(at, 'base.png'), 'x');
  const write = (image: object) => { writeFileSync(join(at, 'motion.json'), JSON.stringify({ image: { base: 'base.png', ...image }, actions: { wink: { use: 'wink' }, talk: { use: 'talk' } } })); return readMotion(join(at, 'motion.json')).notes.join('\n'); };
  expect(write({ eyes: [[1, 1, 2, 2]] })).toMatch(/wink 要闭着眼.*没有闭眼图[\s\S]*talk 要张嘴.*没有张嘴图/);
  writeFileSync(join(at, 'c.png'), 'x');
  expect(write({ eyes: [[1, 1, 2, 2]], eyesClosed: 'c.png', mouthOpen: 'c.png', mouth: [1, 1, 1, 1] })).toBe('');
});

it('预览网页自己就能开：按钮写着怎么触发，里面没有外链，名字里的尖括号不会变成标签', () => {
  const html = previewHtml({ name: '<b>猫</b>', svg: '<svg viewBox="0 0 1 1"></svg>', actions: { idle: { use: 'breathe' }, 晕: { use: 'dizzy' } }, triggers: { idle: 'always', 晕: 'poke x3' } });
  expect(html).toContain('data-play="晕">晕<small>连点 3 下</small>');
  expect(html).not.toContain('data-play="idle"');
  expect(html).not.toContain('<b>');
  expect(html).not.toMatch(/(?:src|href)="http/);
});

it('没有 ffmpeg 时，几张 PNG 拼成一张会动的 PNG', () => {
  const chunk = (type: string, data: Buffer) => { const body = Buffer.concat([Buffer.from(type), data]); const n = Buffer.alloc(4); n.writeUInt32BE(data.length); const c = Buffer.alloc(4); c.writeUInt32BE(crc32(body)); return Buffer.concat([n, body, c]); };
  const png = (v: number) => Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', Buffer.from('00000001000000010800000000', 'hex')), chunk('IDAT', deflateSync(Buffer.from([0, v]))), chunk('IEND', Buffer.alloc(0))]);
  const out = animatedPng([png(0), png(90), png(200)], 50);
  const seen: string[] = []; const order: number[] = [];
  for (let at = 8; at < out.length;) {
    const n = out.readUInt32BE(at); const type = out.toString('latin1', at + 4, at + 8); seen.push(type);
    expect(crc32(out.subarray(at + 4, at + 8 + n))).toBe(out.readUInt32BE(at + 8 + n));
    if (type === 'fcTL' || type === 'fdAT') order.push(out.readUInt32BE(at + 8));
    at += n + 12;
  }
  expect(seen).toEqual(['IHDR', 'acTL', 'fcTL', 'IDAT', 'fcTL', 'fdAT', 'fcTL', 'fdAT', 'IEND']);
  expect(order).toEqual([0, 1, 2, 3, 4]);
});
