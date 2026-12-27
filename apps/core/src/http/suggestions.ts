import type { Hono } from 'hono';
import type { CoreEvent, SuggestionsResponse } from '@yuan/shared';
import type { Ledger } from '../ledger/db.ts';
import { closeSuggestion, liveSuggestions } from '../suggest/store.ts';

// 点一条推荐：看板自己把 ask 当主人的话发出去，这里只记它被拿走了。
export function mountSuggestions(app: Hono, deps: { ledger: Ledger; emit: (event: CoreEvent) => void }): void {
  const { ledger, emit } = deps;

  app.get('/api/suggestions', (c) => c.json({ suggestions: liveSuggestions(ledger) } satisfies SuggestionsResponse));

  for (const [action, how] of [['take', 'taken'], ['drop', 'dropped']] as const) {
    app.post(`/api/suggestions/:id/${action}`, (c) => {
      if (!closeSuggestion(ledger, c.req.param('id'), how, new Date())) return c.json({ error: '没有这条' }, 404);
      emit({ type: 'suggestions.updated', data: { suggestions: liveSuggestions(ledger) } });
      return c.json({ ok: true });
    });
  }
}
