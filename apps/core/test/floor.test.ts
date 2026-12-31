import { expect, it } from 'vitest';
import { classifyFloorActions as floorActions, pushDirs } from '../src/policy/pdp.ts';
import { classifyDenied } from '../src/workers/permission-policy.ts';
import { resolve } from 'node:path';

const hit = (c: string) => floorActions(c);

it.each([
  ['git push origin main', 'push'],
  ['git merge feature', 'merge'],
  ['npm publish', 'publish'],
  ['pnpm publish --no-git-checks', 'publish'],
  ['vercel deploy --prod', 'deploy'],
  ['wrangler deploy', 'deploy'],
  ['pnpm run deploy', 'deploy'],
  ['gh pr create --title x', 'external_send'],
  ['gh issue comment 3 -b hi', 'external_send'],
  ['security find-generic-password -s x', 'credentials'],
])('%s 命中 %s', (cmd, action) => {
  expect(hit(cmd).length).toBeGreaterThan(0);
  expect(hit(cmd)).toContain(action);
});

it.each([
  'git status',
  'git log --oneline -5',
  'git commit -m "push the button"',
  'npm install',
  'pnpm test',
  'gh pr list',
  'echo "git push"',
  "echo 'security find-generic-password'",
  'ls ~/Desktop',
])('%s 放行', (cmd) => {
  expect(hit(cmd)).toEqual([]);
});

it.each([
  'cd repo && git push',
  'a; git push',
  'x | git push',
  'echo hi\ngit push',
  '(git push)',
  '`git push`',
  'sudo git push',
  'FOO=1 git push',
  'env git push',
  'git -C repo push origin HEAD',
  'git -c user.name=t push',
  "bash -c 'git push'",
  'sh -c "cd x && git push"',
])('绕一圈也认得：%s', (cmd) => {
  expect(hit(cmd)).toContain('push');
});

// gh repo create 建仓不算推；带 --push 才算，推的是 --source 指的目录。
it('gh repo create：不带 --push 放行，带了按推送算', () => {
  expect(floorActions('gh repo create x --private --source .')).toEqual([]);
  expect(floorActions('gh repo create x --source . --push')).toEqual(['push']);
  expect(floorActions('cd sub && gh repo create x --push')).toEqual(['push']);
});

it('classifyDenied：gh repo create --push 是 push，没有 --push 不是', () => {
  const req = (command: string) => ({ toolCall: { name: 'Bash', rawInput: { command } } });
  expect(classifyDenied(req('gh repo create x --source . --push'))).toBe('push');
  expect(classifyDenied(req('gh repo create x --source .'))).toBeNull();
});

it.each([
  ['gh repo create x --source . --push', ['/w']],
  ['gh repo create x --source=sub --push', ['/w/sub']],
  ['gh repo create x -s ./x --push', ['/w/x']],
  ['gh repo create x --push', ['/w']],
  ['cd /other && gh repo create x --push', ['/other']],
  ['cd sub && gh repo create x --source .. --push', ['/w']],
  ['git -C a push && git push', ['/w/a', '/w']],
  ['gh repo create x --source $DIR --push', null],
  ['gh repo create x', []],
])('pushDirs %s', (cmd, dirs) => {
  expect(pushDirs(cmd, resolve('/w'), '/home/h')).toEqual(dirs && dirs.map((dir) => resolve(dir)));
});
