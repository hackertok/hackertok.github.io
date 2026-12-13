// Shared Service Worker registration tracker.
//
// `navigator.serviceWorker.ready` never rejects per spec: if `/sw.js` isn't
// registered (e.g. `npm run dev`, Firefox Private Browsing, or Playwright's
// default `serviceWorkers: 'block'`), awaiting `.ready` hangs forever. Tracking
// registration through this module lets push setup resolve cleanly to `null`.

const DEFAULT_READY_TIMEOUT_MS = 4_000;

let registrationPromise: Promise<ServiceWorkerRegistration | null> | null = null;

function waitForReady(
  reg: ServiceWorkerRegistration,
  timeoutMs: number,
): Promise<ServiceWorkerRegistration | null> {
  if (reg.active) return Promise.resolve(reg);
  const pending = reg.installing ?? reg.waiting;
  if (!pending) return Promise.resolve(null);

  return new Promise<ServiceWorkerRegistration | null>((resolve) => {
    let settled = false;
    const finish = (value: ServiceWorkerRegistration | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      pending.removeEventListener('statechange', onStateChange);
      resolve(value);
    };

    const onStateChange = () => {
      if (pending.state === 'activated' && reg.active) {
        finish(reg);
      } else if (pending.state === 'redundant') {
        finish(null);
      }
    };

    const timer = setTimeout(() => finish(null), timeoutMs);
    pending.addEventListener('statechange', onStateChange);
    void navigator.serviceWorker.ready.then((readyReg) => finish(readyReg));
  });
}

/**
 * Registers `/sw.js` in production after `window.load` (pure progressive
 * enhancement). Safe to call once from `src/main.tsx`.
 */
export function registerAppServiceWorker(): void {
  if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return;
  if (registrationPromise) return;

  registrationPromise = new Promise<ServiceWorkerRegistration | null>((resolve) => {
    const start = () => {
      navigator.serviceWorker
        .register('/sw.js')
        .then((reg) => waitForReady(reg, DEFAULT_READY_TIMEOUT_MS))
        .then(resolve)
        .catch(() => {
          /* offline/push SW support is optional — resolve cleanly instead of hanging */
          resolve(null);
        });
    };

    if (document.readyState === 'complete') {
      start();
    } else {
      window.addEventListener('load', start, { once: true });
    }
  });
}

/**
 * Resolves the active ServiceWorkerRegistration, or `null` when unavailable,
 * unregistered in dev, blocked, or timed out. Never hangs indefinitely.
 */
export async function getServiceWorkerRegistration(
  timeoutMs = DEFAULT_READY_TIMEOUT_MS,
): Promise<ServiceWorkerRegistration | null> {
  if (!('serviceWorker' in navigator)) return null;

  if (registrationPromise) {
    return registrationPromise;
  }

  // Dev server or test environment where `registerAppServiceWorker` didn't run:
  // only wait on `.ready` if a registration already exists for this scope.
  try {
    const existing = await navigator.serviceWorker.getRegistration();
    if (!existing) return null;
    if (existing.active) return existing;
    return await waitForReady(existing, timeoutMs);
  } catch {
    return null;
  }
}

/** @internal Reset module state between unit tests. */
export function __resetServiceWorkerHelperForTests(): void {
  registrationPromise = null;
}
