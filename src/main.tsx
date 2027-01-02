import React from 'react';
import { createRoot } from 'react-dom/client';
import './styles/tokens.css';
import './styles/layout.css';
import './styles/components.css';
import './styles/canvas.css';
import { App } from './App';
import { installGlobalErrorLogging } from './utils/logger';

installGlobalErrorLogging();

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
