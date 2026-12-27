import type { Hono } from 'hono';
import { archiveLiveSkill, approveSkill, rejectSkill, skillText, skillsOverview } from '../agent/skills.ts';
import type { Ledger } from '../ledger/db.ts';

export function mountSkills(app: Hono, deps: { dataDir: string; ledger: Ledger; botsChanged?: () => void }): void {
  const { dataDir, ledger } = deps;
  const missing = (c: { json: (b: unknown, s: 404) => Response }) => c.json({ error: '没有这个技能' }, 404);

  // 名字会拼进路径：带斜杠或点开头的一律当不存在。
  app.use('/api/skills/*', async (c, next) => {
    const bad = decodeURIComponent(c.req.path).split('/').slice(3).some((part) => part.startsWith('.') || part.includes('\\'));
    return bad ? missing(c) : next();
  });
  app.get('/api/skills', (c) => c.json(skillsOverview(dataDir, ledger)));
  app.get('/api/skills/:name', (c) => {
    const text = skillText(dataDir, c.req.param('name'));
    return text === undefined ? missing(c) : c.json({ name: c.req.param('name'), text });
  });
  app.post('/api/skills/pending/:name/approve', (c) => {
    if (!approveSkill(dataDir, ledger, c.req.param('name'))) return missing(c);
    deps.botsChanged?.();
    return c.json({ ok: true });
  });
  app.post('/api/skills/pending/:name/reject', (c) => rejectSkill(dataDir, ledger, c.req.param('name')) ? c.json({ ok: true }) : missing(c));
  app.post('/api/skills/:name/archive', (c) => archiveLiveSkill(dataDir, ledger, c.req.param('name')) ? c.json({ ok: true }) : missing(c));
}
