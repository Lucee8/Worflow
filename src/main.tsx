import {StrictMode} from 'react';
import {createRoot} from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import App from './App.tsx';
import './index.css';
import { initNumberInputWheelFix } from './hooks/usePreventNumberInputScroll';

// Globally disable mouse wheel scroll increment/decrement on number inputs
initNumberInputWheelFix();

// Register PWA Service Worker for Windows Desktop / Mobile installability and automatic static asset updates
if (typeof window !== 'undefined' && 'serviceWorker' in navigator) {
  registerSW({
    immediate: true,
    onRegisteredSW(_swUrl, registration) {
      if (!registration) return;
      // Check for new deployments hourly so Hostinger updates propagate cleanly
      setInterval(() => {
        registration.update().catch(() => {});
      }, 60 * 60 * 1000);
    },
  });
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
