import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { YUAN_LOOK } from '@yuan/shared';
import { expect, it } from 'vitest';
import { LookView } from '../src/look.tsx';
import { done, shy, swirl } from './look-paths.ts';

function checkEyes(svg: string, face: string, paths: string[]) {
  const group = svg.split('data-p="face"')[1]?.split(`data-f="${face}"`)[1]?.split('data-f=')[0] ?? '';
  expect(group).not.toMatch(/<ellipse|look-blush/);
  expect([...group.matchAll(/<path\b[^>]* d="([^"]+)"/g)].map(m => m[1])).toEqual(paths);
  if (face === 'dizzy') {
    expect(group).toContain('translate(-10.5 0)');
    expect(group).toContain('translate(10.5 0) scale(-1 1)');
    expect(group.match(/data-p="swirl"/g)).toHaveLength(2);
  }
}

it('看板的挤眼、眩晕、微笑只画眼睛', () => {
  const svg = renderToStaticMarkup(createElement(LookView, { look: YUAN_LOOK, mood: 'done', size: 'l', live: true }));
  checkEyes(svg, 'shy', [shy]);
  checkEyes(svg, 'dizzy', [swirl, swirl]);
  checkEyes(svg, 'done', [done]);
});

it('Mac 开屏戳出的挤眼和眩晕与看板一致', () => {
  const svg = readFileSync(new URL('../../mac/splash.html', import.meta.url), 'utf8').split('</svg>')[0] ?? '';
  checkEyes(svg, 'shy', [shy]);
  checkEyes(svg, 'dizzy', [swirl, swirl]);
});
