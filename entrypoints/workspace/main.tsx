import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from '../sidepanel/App';
import { OutreachProvider } from '../sidepanel/OutreachComposer';
import '../sidepanel/style.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode><OutreachProvider><App workspace /></OutreachProvider></StrictMode>,
);
