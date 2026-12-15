import React from 'react';
import ReactDOM from 'react-dom/client';
import '@douyinfe/semi-ui-19/dist/css/semi.min.css';
import { LocaleProvider } from '@douyinfe/semi-ui-19';
import zh_CN from '@douyinfe/semi-ui-19/lib/es/locale/source/zh_CN';
import App from './App';
import './index.css';
import { initTauriBridgeIfNeeded } from './tauriBridge';

void initTauriBridgeIfNeeded().finally(() => {
  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <LocaleProvider locale={zh_CN}>
        <App />
      </LocaleProvider>
    </React.StrictMode>
  );
});
