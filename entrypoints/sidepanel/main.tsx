import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import './style.css';
import { OutreachProvider } from './OutreachComposer';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <OutreachProvider>
      <App />
    </OutreachProvider>
  </React.StrictMode>,
);
