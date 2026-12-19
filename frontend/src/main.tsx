import React from 'react';
import ReactDOM from 'react-dom/client';
import { HashRouter } from 'react-router-dom';
import { message } from 'antd';
import AppProviders from './AppProviders';
import './index.css';

// Keep toasts below the 64px sticky header instead of covering navigation.
message.config({ top: 76 });

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <HashRouter>
      <AppProviders />
    </HashRouter>
  </React.StrictMode>
);
