import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  __registerServiceWorkerForTests,
  __resetServiceWorkerHelperForTests,
  getServiceWorkerRegistration,
} from './serviceWorker';

interface FakeWorker {
  state: ServiceWorkerState;
  listeners: Set<() => void>;
  addEventListener: (type: string, cb: () => void) => void;
  removeEventListener: (type: string, cb: () => void) => void;
  setState: (state: ServiceWorkerState) => void;
}

function makeFakeWorker(initialState: ServiceWorkerState): FakeWorker {
  const listeners = new Set<() => void>();
  return {
    state: initialState,
    listeners,
    addEventListener(type, cb) {
      if (type === 'statechange') listeners.add(cb);
    },
    removeEventListener(type, cb) {
      if (type === 'statechange') listeners.delete(cb);
    },
    setState(state) {
      this.state = state;
      for (const cb of [...listeners]) cb();
    },
  };
}

function neverSettlingReady(): Promise<ServiceWorkerRegistration> {
  return new Promise<ServiceWorkerRegistration>(() => {
    /* intentionally pending to simulate browser .ready before activation */
  });
}

describe('serviceWorker registration helper', () => {
  const origSwDescriptor = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker');

  beforeEach(() => {
    __resetServiceWorkerHelperForTests();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    if (origSwDescriptor) {
      Object.defineProperty(navigator, 'serviceWorker', origSwDescriptor);
    } else {
      delete (navigator as unknown as { serviceWorker?: unknown }).serviceWorker;
    }
  });

  it('does not permanently poison future lookups when first-visit SW install times out', async () => {
    const installing = makeFakeWorker('installing');
    const reg = {
      active: null as unknown as ServiceWorker | null,
      installing,
      waiting: null,
    } as unknown as ServiceWorkerRegistration;

    const register = vi.fn().mockResolvedValue(reg);
    const getRegistration = vi.fn().mockResolvedValue(reg);
    Object.defineProperty(navigator, 'serviceWorker', {
      value: {
        register,
        getRegistration,
        ready: neverSettlingReady(),
      },
      configurable: true,
    });

    __registerServiceWorkerForTests(1_000);
    const firstLookup = getServiceWorkerRegistration();
    await vi.advanceTimersByTimeAsync(1_100);
    await expect(firstLookup).resolves.toBeNull();

    // Once the SW finishes activating, a subsequent call recovers via getRegistration().
    (reg as { active: ServiceWorker | null }).active = makeFakeWorker('activated') as unknown as ServiceWorker;
    const secondLookup = await getServiceWorkerRegistration();
    expect(secondLookup).toBe(reg);
    expect(register).toHaveBeenCalledTimes(1);
    expect(getRegistration).toHaveBeenCalledTimes(1);
  });

  it('resolves reg when pending worker becomes redundant because reg.active is already set', async () => {
    const installing = makeFakeWorker('installing');
    const reg = {
      active: null as unknown as ServiceWorker | null,
      installing,
      waiting: null,
    } as unknown as ServiceWorkerRegistration;

    Object.defineProperty(navigator, 'serviceWorker', {
      value: {
        getRegistration: vi.fn().mockResolvedValue(reg),
        ready: neverSettlingReady(),
      },
      configurable: true,
    });

    const lookup = getServiceWorkerRegistration(4_000);
    await Promise.resolve();
    (reg as { active: ServiceWorker | null }).active = makeFakeWorker('activated') as unknown as ServiceWorker;
    installing.setState('redundant');

    await expect(lookup).resolves.toBe(reg);
  });

  it('short-circuits subsequent lookups when register() definitively rejects', async () => {
    const register = vi.fn().mockRejectedValue(new DOMException('Blocked', 'SecurityError'));
    const getRegistration = vi.fn();
    Object.defineProperty(navigator, 'serviceWorker', {
      value: {
        register,
        getRegistration,
        ready: neverSettlingReady(),
      },
      configurable: true,
    });

    __registerServiceWorkerForTests(1_000);
    await expect(getServiceWorkerRegistration()).resolves.toBeNull();
    await expect(getServiceWorkerRegistration()).resolves.toBeNull();
    expect(register).toHaveBeenCalledTimes(1);
    expect(getRegistration).not.toHaveBeenCalled();
  });
});
