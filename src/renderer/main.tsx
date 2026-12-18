import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { ErrorBoundary } from './components/ErrorBoundary';
import { GpuMonitor } from './components/GpuMonitor';
import { GroupMonitor } from './components/GroupMonitor';
import './style.css';

const view = new URLSearchParams(window.location.search).get('view');
const surface = view === 'gpu' ? 'gpu' : view === 'group' ? 'group' : 'main';
if (window.desktop?.platform === 'darwin') {
  document.documentElement.classList.add('platform-darwin');
}
createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ErrorBoundary surface={surface}>
      {surface === 'gpu' ? <GpuMonitor /> : surface === 'group' ? <GroupMonitor /> : <App />}
    </ErrorBoundary>
  </React.StrictMode>,
);
