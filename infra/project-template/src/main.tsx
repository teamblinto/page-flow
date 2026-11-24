import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
// generate writes src/App.tsx from the approved plan.
import App from './App';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
