import '@fontsource/golos-text/400.css';
import '@fontsource/golos-text/500.css';
import '@fontsource/golos-text/600.css';
import '@fontsource/golos-text/700.css';
import './styles/tokens.css';
import './styles/base.css';
import './styles/app.css';
import './styles/clients.css';
import './styles/catalog.css';
import './styles/stock.css';
import './styles/orders.css';
import './styles/finance.css';
import './styles/management.css';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { ApiError } from './api';
import { App } from './App';
import { initI18n } from './i18n';

initI18n();

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // Отказ сервера (нет входа, нет прав) не повторяется — повторяется только сбой связи.
      retry: (count, err) => !(err instanceof ApiError && err.status >= 400 && err.status < 500) && count < 1,
      refetchOnWindowFocus: true,
    },
  },
});

const root = document.getElementById('root');
if (!root) throw new Error('Нет элемента #root');

createRoot(root).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>
  </StrictMode>,
);
