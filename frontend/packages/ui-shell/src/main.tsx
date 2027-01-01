import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import './styles/base.css';
import './styles/shell.css';
import './styles/portal.css';
import './styles/deployment.css';
import './styles/recovery.css';

const root = document.getElementById('root');
if (!root) throw new Error('The page has no #root element to mount the workbench into.');

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>
);
