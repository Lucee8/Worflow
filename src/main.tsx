import {StrictMode} from 'react';
import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import './index.css';
import { initNumberInputWheelFix } from './hooks/usePreventNumberInputScroll';

// Globally disable mouse wheel scroll increment/decrement on number inputs
initNumberInputWheelFix();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
