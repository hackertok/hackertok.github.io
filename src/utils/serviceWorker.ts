// Shared Service Worker registration tracker.
//
// `navigator.serviceWorker.ready` never rejects per spec: if `/sw.js` isn't
// registered (e.g. `npm run dev`, Firefox Private Browsing, or Playwright's
// default `serviceWorkers: 'block'`), awaiting `.ready` hangs forever. Tracking
// registration through this module lets push setup resolve cleanly to `null`.

const DEFAULT_READY_TIMEOUT_MS = 4_000;

let registrationPromise: Promise<ServiceWorkerRegistration | null> | null = null;
let registrationBlocked = false;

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
      if (reg.active) {
        finish(reg);
      } else if (pending.state === 'redundant') {
        finish(null);
      }
    };

    const timer = setTimeout(() => finish(null), timeoutMs);
    pending.addEventListener('statechange', onStateChange);
    void navigator.serviceWorker?.ready
      ?.then((readyReg) => finish(readyReg))
      .catch(() => {
        /* ignore */
      });
  });
}

function startServiceWorkerRegistration(timeoutMs = DEFAULT_READY_TIMEOUT_MS): void {
  if (!('serviceWorker' in navigator)) return;
  if (registrationPromise || registrationBlocked) return;

  registrationPromise = new Promise<ServiceWorkerRegistration | null>((resolve) => {
    const start = () => {
      navigator.serviceWorker
        .register('/sw.js')
        .then((reg) => waitForReady(reg, timeoutMs))
        .then((readyReg) => {
          if (!readyReg) {
            // Do not permanently cache a slow-install timeout or transient redundant
            // state as null — a later lookup can pick up the SW once it activates.
            registrationPromise = null;
          }
          resolve(readyReg);
        })
        .catch(() => {
          /* offline/push SW support is blocked/unavailable — resolve cleanly instead of hanging */
          registrationBlocked = true;
          registrationPromise = null;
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
 * Registers `/sw.js` in production after `window.load` (pure progressive
 * enhancement). Safe to call once from `src/main.tsx`.
 */
export function registerAppServiceWorker(): void {
  if (!import.meta.env.PROD) return;
  startServiceWorkerRegistration();
}

/**
 * Resolves the active ServiceWorkerRegistration, or `null` when unavailable,
 * unregistered in dev, blocked, or timed out. Never hangs indefinitely.
 */
export async function getServiceWorkerRegistration(
  timeoutMs = DEFAULT_READY_TIMEOUT_MS,
): Promise<ServiceWorkerRegistration | null> {
  if (!('serviceWorker' in navigator) || registrationBlocked) return null;

  if (registrationPromise) {
    return registrationPromise;
  }

  // Dev server, tests, or after a slow first-visit install timeout:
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
  registrationBlocked = false;
}

/** @internal Exercise the production registration path in unit tests. */
export function __registerServiceWorkerForTests(timeoutMs?: number): void {
  startServiceWorkerRegistration(timeoutMs);
}
