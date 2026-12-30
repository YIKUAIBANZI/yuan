import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import { prefetchParts } from './later.tsx';
import './styles/tokens.css';
import './styles/base.css';
import './styles/chat.css';
import './styles/workspace.css';
import './styles/task.css';
import './styles/doc.css';
import './styles/side.css';
import './styles/sheet.css';
import './styles/settings.css';
import './styles/connectors.css';
import './styles/providers.css';
import './styles/usage.css';
import './styles/quota.css';
import { applyTheme, readTheme } from './ui-state.ts';

// 手动选过主题的，首帧前就套上，避免先闪一下系统色。
applyTheme(readTheme());

const root = document.getElementById('root');
if (root === null) throw new Error('缺少 #root');
createRoot(root).render(<StrictMode><App /></StrictMode>);
prefetchParts();
