// In-memory session token management for Live Digital BD Lock System.
// Tokens are intentionally kept in JS memory only (never localStorage or sessionStorage).

export type LockMode = 'env' | 'claimed' | 'setup';
export type AuthRole = 'admin' | 'creator';

export interface AuthStatusResponse {
  locked: boolean;
  unlocked: boolean;
  mode: LockMode;
  role: AuthRole | null;
  needsSetup: boolean;
  managedByEnv: boolean;
}

export interface AuthActionResult {
  ok: boolean;
  error?: string;
  mode?: LockMode;
  role?: AuthRole;
  needsSetup?: boolean;
}

let inMemorySessionToken: string | null = null;
let fetchInterceptorInstalled = false;
let onUnauthorizedCallback: (() => void) | null = null;

export function isAppLockDisabled(): boolean {
  if (typeof import.meta !== 'undefined' && import.meta.env?.VITE_DISABLE_LOCK === 'true') {
    return true;
  }
  if (typeof window !== 'undefined') {
    const win = window as unknown as {
      AndroidBrowser?: unknown;
      AndroidDownloader?: unknown;
    };
    if (Boolean(win.AndroidBrowser && win.AndroidDownloader)) {
      return true;
    }
  }
  return false;
}

function notifyAndroidLockState(locked: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    const authBridge = (
      window as unknown as {
        AndroidAuth?: { setLockActive?: (isLocked: boolean) => void };
      }
    ).AndroidAuth;
    if (authBridge && typeof authBridge.setLockActive === 'function') {
      authBridge.setLockActive(locked);
    }
  } catch {
    // Ignore native bridge notification errors
  }
}

export function getInMemoryToken(): string | null {
  return inMemorySessionToken;
}

export function setInMemoryToken(token: string | null): void {
  inMemorySessionToken = token;
  notifyAndroidLockState(!token);
}

export function registerUnauthorizedHandler(handler: (() => void) | null): void {
  onUnauthorizedCallback = handler;
}

export async function authFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const nativeFetch = originalFetchRef || globalThis.fetch.bind(globalThis);
  const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  let isSameOriginApi = false;
  try {
    if (rawUrl.startsWith('/api/')) {
      isSameOriginApi = true;
    } else {
      const parsed = new URL(rawUrl, window.location.origin);
      isSameOriginApi = parsed.origin === window.location.origin && parsed.pathname.startsWith('/api/');
    }
  } catch {
    isSameOriginApi = false;
  }

  if (!isSameOriginApi) {
    return nativeFetch(input, init);
  }

  const headers = new Headers(init?.headers || (input instanceof Request ? input.headers : undefined));
  if (!headers.has('X-Requested-With')) {
    headers.set('X-Requested-With', 'XMLHttpRequest');
  }
  if (inMemorySessionToken && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${inMemorySessionToken}`);
  }

  const nextInit: RequestInit = {
    ...init,
    headers,
    credentials: init?.credentials || 'same-origin',
  };

  const response = await nativeFetch(input, nextInit);

  const isAuthRoute =
    rawUrl.startsWith('/api/auth/') ||
    (rawUrl.includes('/api/auth/') && rawUrl.startsWith(window.location.origin));
  if (response.status === 401 && !isAuthRoute && !isAppLockDisabled()) {
    inMemorySessionToken = null;
    notifyAndroidLockState(true);
    if (onUnauthorizedCallback) {
      onUnauthorizedCallback();
    }
  }

  return response;
}

let originalFetchRef: typeof window.fetch | null = null;

export function installAuthFetchInterceptor(): void {
  if (typeof window === 'undefined' || fetchInterceptorInstalled) return;
  fetchInterceptorInstalled = true;

  originalFetchRef = window.fetch.bind(window);
  const wrappedFetch: typeof window.fetch = (input, init) => authFetch(input, init);

  try {
    const desc =
      Object.getOwnPropertyDescriptor(window, 'fetch') ||
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(window) || {}, 'fetch');
    if (desc && desc.writable && !desc.set) {
      window.fetch = wrappedFetch;
    } else if (!desc || desc.configurable) {
      Object.defineProperty(window, 'fetch', {
        value: wrappedFetch,
        writable: true,
        configurable: true,
        enumerable: desc ? Boolean(desc.enumerable) : true,
      });
    } else if (desc.set) {
      window.fetch = wrappedFetch;
    }
  } catch {
    // Environment exposes a read-only getter-only window.fetch (e.g. sandboxed iframe/proxy).
    // Cookie-based HttpOnly session auth + explicit headers in privateAuth calls continue working safely.
  }
}

export async function fetchAuthStatus(): Promise<AuthStatusResponse> {
  const res = await authFetch('/api/auth/status', {
    cache: 'no-store',
    credentials: 'same-origin',
  });
  if (!res.ok) {
    throw new Error('Unable to check lock status.');
  }
  const data = (await res.json()) as AuthStatusResponse;
  notifyAndroidLockState(data.locked);
  return data;
}

export async function setupInitialPasscode(passcode: string): Promise<AuthActionResult> {
  try {
    const res = await authFetch('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
      credentials: 'same-origin',
      body: JSON.stringify({ passcode }),
    });
    const data = (await res.json().catch(() => ({}))) as {
      token?: string;
      mode?: LockMode;
      role?: AuthRole;
      error?: string;
    };
    if (!res.ok) {
      return { ok: false, error: data.error || 'Could not set passcode.' };
    }
    setInMemoryToken(data.token || null);
    return { ok: true, mode: data.mode || 'claimed', role: data.role || 'admin' };
  } catch {
    return { ok: false, error: 'Network error while saving passcode.' };
  }
}

export async function unlockWithPasscode(passcode: string): Promise<AuthActionResult> {
  try {
    const res = await authFetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
      credentials: 'same-origin',
      body: JSON.stringify({ passcode }),
    });
    const data = (await res.json().catch(() => ({}))) as {
      token?: string;
      mode?: LockMode;
      role?: AuthRole;
      error?: string;
      needsSetup?: boolean;
    };
    if (!res.ok) {
      return {
        ok: false,
        error: data.error || 'Incorrect passcode.',
        needsSetup: Boolean(data.needsSetup),
      };
    }
    setInMemoryToken(data.token || null);
    return { ok: true, mode: data.mode, role: data.role || 'admin' };
  } catch {
    return { ok: false, error: 'Network error while unlocking.' };
  }
}

export async function lockAppNow(): Promise<void> {
  try {
    await authFetch('/api/auth/logout', {
      method: 'POST',
      headers: { 'X-Requested-With': 'XMLHttpRequest' },
      credentials: 'same-origin',
    });
  } catch {
    // Even if network fails, clear local memory token immediately
  }
  setInMemoryToken(null);
}

export async function changeLockPasscode(
  currentPasscode: string,
  newPasscode: string
): Promise<AuthActionResult> {
  try {
    const res = await authFetch('/api/auth/change-passcode', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
      credentials: 'same-origin',
      body: JSON.stringify({ currentPasscode, newPasscode }),
    });
    const data = (await res.json().catch(() => ({}))) as {
      token?: string;
      error?: string;
    };
    if (!res.ok) {
      return { ok: false, error: data.error || 'Could not update passcode.' };
    }
    if (data.token) {
      setInMemoryToken(data.token);
    }
    return { ok: true };
  } catch {
    return { ok: false, error: 'Network error while updating passcode.' };
  }
}

export async function changeCreatorPasscode(newPasscode: string): Promise<AuthActionResult> {
  try {
    const res = await authFetch('/api/auth/change-creator-passcode', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
      credentials: 'same-origin',
      body: JSON.stringify({ newPasscode }),
    });
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    if (!res.ok) {
      return { ok: false, error: data.error || 'Could not update creator passcode.' };
    }
    return { ok: true };
  } catch {
    return { ok: false, error: 'Network error while updating creator passcode.' };
  }
}
