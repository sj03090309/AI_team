import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App';
import './index.css';

/**
 * Demo mode: the dashboard with no server, replaying example data. On for a
 * build made with VITE_DEMO=1 (`pnpm build:demo`) or when the address has
 * `?demo`. The demo code is imported only when it is needed.
 */
function wantsDemo(): boolean {
  if (import.meta.env.VITE_DEMO === '1') return true;
  const flag = new URLSearchParams(window.location.search).get('demo');
  return flag !== null && flag !== '0' && flag !== 'false';
}

async function start(): Promise<void> {
  if (wantsDemo()) {
    const { installDemo } = await import('./demo');
    await installDemo();
  }
  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
}

void start();
