// yuan chat 在终端里的入口：接上真终端、起会话、走的时候把终端还原。
import { readFileSync } from 'node:fs';
import { getTerminalColorMode, ProcessTerminal, TuiMainScreen } from '@earendil-works/pi-tui';
import type { CommandsResponse } from '@yuan/shared';
import { CoreDown, get, type Link } from '../client.ts';
import { Session } from '../session.ts';
import { App, FRAME_MS } from './app.ts';
import { Catalog, Completion, Prompt } from './prompt.ts';
import { Theme } from './theme.ts';

const { version } = JSON.parse(readFileSync(new URL('../../../../../package.json', import.meta.url), 'utf8')) as { version: string };
const OWN = [
  { name: 'quit', label: '退出', description: '断开终端，元照常运行', kind: 'action' as const },
];

export async function runTui(link: Link, first?: string): Promise<number> {
  const theme = new Theme(process.env.NO_COLOR ? 'none' : getTerminalColorMode());
  const tui = new TuiMainScreen(new ProcessTerminal());
  const prompt = new Prompt(tui, theme);
  const catalog = new Catalog(() => get<CommandsResponse>(link, app.session.at('/api/commands')), () => app.session.here(), id => app.session.workerName(id), OWN);
  prompt.setAutocompleteProvider(new Completion(catalog));
  const app: App = new App({ theme, prompt, catalog, version, screen: { rows: () => tui.terminal.rows, requestRender: () => { tui.requestRender(); } } });
  const session = app.session = new Session(link, app, { pipe: false });
  tui.addChild(app);
  tui.setFocus(prompt);
  tui.addInputListener(data => app.key(data) ? { consume: true } : undefined);

  // 被外面叫停也走同一条路，光标和输入模式才还得回去。
  const quit = () => { app.quit(); };
  process.once('SIGTERM', quit); process.once('SIGHUP', quit);
  tui.start();
  const recolor = ({ background }: { background?: { r: number; g: number; b: number } }) => { if (background) { theme.setBackground(background); app.recolor(); } };
  void tui.queryTerminalColors({ timeoutMs: 1000, onLateReply: recolor }).then(recolor);
  const ticking = setInterval(() => { app.tick(); }, FRAME_MS);
  try {
    // 还没连好就按了 Ctrl-C 也走得掉。
    const talking = (async () => { if (await session.start() && first !== undefined) await app.first(first); })();
    talking.catch((error: unknown) => { if (error instanceof CoreDown) session.lost(); });
    await Promise.race([app.left, session.gone, talking.then(() => new Promise<never>(() => {}))]);
    await session.close();
    return session.exitCode ?? 0;
  } finally {
    clearInterval(ticking);
    process.off('SIGTERM', quit); process.off('SIGHUP', quit);
    app.close();
    tui.renderNow();
    tui.stop();
  }
}
