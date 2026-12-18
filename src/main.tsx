import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App'
import { pruneExpiredViewed } from './utils/viewedItems'
import { enableTouchActiveStates } from './utils/touchActiveStates'
import { registerAppServiceWorker } from './utils/serviceWorker'

// Clean up expired viewed entries on app load (runs exactly once)
pruneExpiredViewed();

enableTouchActiveStates();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)

// Register the offline app-shell / Web Push service worker (production only, so
// it never interferes with the dev server / HMR). Pure progressive enhancement.
registerAppServiceWorker();
