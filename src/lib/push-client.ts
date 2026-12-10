'use client';

import type { PushScope } from '@/types/database';

export interface PushStatusResult {
  supported: boolean;
  unsupportedReason: string | null;
  permission: NotificationPermission;
  vapidConfigured: boolean;
  vapidPublicKey: string | null;
  isSubscribed: boolean;
  browserSubscribed: boolean;
  keyMismatch: boolean;
  deviceCount: number;
  endpoint: string | null;
  error?: string;
}

export interface EnablePushResult {
  ok: boolean;
  permission: NotificationPermission;
  endpoint: string | null;
  error?: string;
}

export interface TestPushResult {
  ok: boolean;
  sent: number;
  failed: number;
  pruned: number;
  error?: string;
}

function disabledKey(scope: PushScope): string {
  return `ap_push_disabled_${scope}`;
}

export function isPushExplicitlyDisabled(scope: PushScope): boolean {
  try {
    return window.localStorage.getItem(disabledKey(scope)) === '1';
  } catch {
    return false;
  }
}

function setPushExplicitlyDisabled(scope: PushScope, disabled: boolean): void {
  try {
    if (disabled) {
      window.localStorage.setItem(disabledKey(scope), '1');
    } else {
      window.localStorage.removeItem(disabledKey(scope));
    }
  } catch {
    // Ignore storage errors in restricted contexts
  }
}

export function checkPushBrowserSupport(): { supported: boolean; reason: string | null } {
  if (typeof window === 'undefined') {
    return { supported: false, reason: 'Running on server.' };
  }
  if (!window.isSecureContext) {
    return {
      supported: false,
      reason: 'Web Push requires HTTPS (or http://localhost).',
    };
  }
  if (
    !('serviceWorker' in navigator) ||
    !('PushManager' in window) ||
    !('Notification' in window)
  ) {
    return {
      supported: false,
      reason: 'Web Push is not supported in this browser.',
    };
  }
  return { supported: true, reason: null };
}

export function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const buffer = new ArrayBuffer(rawData.length);
  const outputArray = new Uint8Array(buffer);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

function arrayBufferMatchesBase64Url(
  buffer: ArrayBuffer | null | undefined,
  base64Url: string | null | undefined
): boolean {
  if (!buffer || !base64Url) return false;
  try {
    const expected = urlBase64ToUint8Array(base64Url);
    const actual = new Uint8Array(buffer);
    if (expected.length !== actual.length) return false;
    for (let i = 0; i < expected.length; i += 1) {
      if (expected[i] !== actual[i]) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export async function registerPushServiceWorker(): Promise<ServiceWorkerRegistration> {
  await navigator.serviceWorker.register('/sw.js', {
    scope: '/',
    updateViaCache: 'none',
  });
  return navigator.serviceWorker.ready;
}

export async function getPushStatus(scope: PushScope): Promise<PushStatusResult> {
  const support = checkPushBrowserSupport();
  if (!support.supported) {
    return {
      supported: false,
      unsupportedReason: support.reason,
      permission:
        typeof window !== 'undefined' && 'Notification' in window
          ? Notification.permission
          : 'default',
      vapidConfigured: false,
      vapidPublicKey: null,
      isSubscribed: false,
      browserSubscribed: false,
      keyMismatch: false,
      deviceCount: 0,
      endpoint: null,
    };
  }

  const permission = Notification.permission;
  let sub: PushSubscription | null = null;

  try {
    const reg = await registerPushServiceWorker();
    sub = await reg.pushManager.getSubscription();
  } catch (err) {
    return {
      supported: true,
      unsupportedReason: null,
      permission,
      vapidConfigured: false,
      vapidPublicKey: null,
      isSubscribed: false,
      browserSubscribed: false,
      keyMismatch: false,
      deviceCount: 0,
      endpoint: null,
      error: err instanceof Error ? err.message : 'Service worker registration failed.',
    };
  }

  const query = new URLSearchParams({ scope });
  if (sub?.endpoint) {
    query.set('endpoint', sub.endpoint);
  }

  try {
    const res = await fetch(`/api/push/subscribe?${query.toString()}`, { cache: 'no-store' });
    const data = (await res.json().catch(() => ({}))) as {
      vapidConfigured?: boolean;
      vapidPublicKey?: string | null;
      subscribed?: boolean;
      deviceCount?: number;
      error?: string;
    };

    const vapidConfigured = Boolean(data.vapidConfigured && data.vapidPublicKey);
    const vapidPublicKey = data.vapidPublicKey ?? null;
    const keyMismatch =
      Boolean(sub && vapidPublicKey) &&
      !arrayBufferMatchesBase64Url(sub?.options?.applicationServerKey, vapidPublicKey);

    return {
      supported: true,
      unsupportedReason: null,
      permission,
      vapidConfigured,
      vapidPublicKey,
      isSubscribed: Boolean(
        permission === 'granted' && sub && data.subscribed && !keyMismatch
      ),
      browserSubscribed: Boolean(sub),
      keyMismatch,
      deviceCount: typeof data.deviceCount === 'number' ? data.deviceCount : 0,
      endpoint: sub?.endpoint ?? null,
      error: res.ok ? undefined : (data.error ?? 'Failed to verify push status.'),
    };
  } catch {
    return {
      supported: true,
      unsupportedReason: null,
      permission,
      vapidConfigured: false,
      vapidPublicKey: null,
      isSubscribed: false,
      browserSubscribed: Boolean(sub),
      keyMismatch: false,
      deviceCount: 0,
      endpoint: sub?.endpoint ?? null,
      error: 'Network error while checking push subscription.',
    };
  }
}

export async function enablePushNotifications(options: {
  scope: PushScope;
  requestPermission?: boolean;
}): Promise<EnablePushResult> {
  const support = checkPushBrowserSupport();
  if (!support.supported) {
    return {
      ok: false,
      permission: 'default',
      endpoint: null,
      error: support.reason ?? 'Web Push is not supported in this browser.',
    };
  }

  if (options.requestPermission !== false) {
    setPushExplicitlyDisabled(options.scope, false);
  }

  let perm = Notification.permission;
  if (perm === 'default') {
    if (options.requestPermission === false) {
      return { ok: false, permission: perm, endpoint: null };
    }
    perm = await Notification.requestPermission();
  }

  if (perm === 'denied') {
    return {
      ok: false,
      permission: perm,
      endpoint: null,
      error:
        'Notifications are blocked in Chrome site settings. Click the site settings icon next to the URL and allow Notifications.',
    };
  }

  if (perm !== 'granted') {
    return {
      ok: false,
      permission: perm,
      endpoint: null,
      error: 'Notification permission was not granted.',
    };
  }

  const metaRes = await fetch(`/api/push/subscribe?scope=${encodeURIComponent(options.scope)}`, {
    cache: 'no-store',
  });
  const meta = (await metaRes.json().catch(() => ({}))) as {
    vapidConfigured?: boolean;
    vapidPublicKey?: string | null;
    error?: string;
  };

  const vapidKey = meta.vapidPublicKey || process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY || null;
  if (!meta.vapidConfigured || !vapidKey) {
    return {
      ok: false,
      permission: perm,
      endpoint: null,
      error:
        meta.error ??
        'VAPID keys are not configured on the server (set NEXT_PUBLIC_VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY).',
    };
  }

  const reg = await registerPushServiceWorker();
  let sub = await reg.pushManager.getSubscription();

  if (sub && !arrayBufferMatchesBase64Url(sub.options?.applicationServerKey, vapidKey)) {
    await sub.unsubscribe().catch(() => {});
    sub = null;
  }

  if (!sub) {
    try {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(vapidKey),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Push service registration failed.';
      return {
        ok: false,
        permission: perm,
        endpoint: null,
        error: `${msg} (If using Brave, enable "Use Google services for push messaging" in settings; avoid Incognito/restricted networks.)`,
      };
    }
  }

  const json = sub.toJSON();
  const saveRes = await fetch('/api/push/subscribe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      endpoint: json.endpoint,
      keys: json.keys,
      scope: options.scope,
    }),
  });

  if (!saveRes.ok) {
    const err = (await saveRes.json().catch(() => ({}))) as { error?: string };
    return {
      ok: false,
      permission: perm,
      endpoint: json.endpoint ?? null,
      error: err.error ?? 'Failed to save push subscription to server.',
    };
  }

  return {
    ok: true,
    permission: perm,
    endpoint: json.endpoint ?? null,
  };
}

export async function disablePushNotifications(scope: PushScope): Promise<void> {
  setPushExplicitlyDisabled(scope, true);
  const support = checkPushBrowserSupport();
  if (!support.supported) return;

  const reg = await navigator.serviceWorker.getRegistration();
  const sub = await reg?.pushManager.getSubscription();
  const endpoint = sub?.endpoint;

  if (sub) {
    await sub.unsubscribe();
  }

  if (endpoint) {
    await fetch('/api/push/subscribe', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpoint }),
    });
  }
}

export async function sendTestWebPush(options: {
  url: '/dashboard' | '/admin' | '/refill-monitor' | '/notifications';
  endpoint?: string | null;
}): Promise<TestPushResult> {
  let endpoint = options.endpoint ?? null;
  if (!endpoint && checkPushBrowserSupport().supported) {
    const reg = await navigator.serviceWorker.getRegistration();
    const sub = await reg?.pushManager.getSubscription();
    endpoint = sub?.endpoint ?? null;
  }

  const res = await fetch('/api/push/test', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...(endpoint ? { endpoint } : {}),
      url: options.url,
    }),
  });

  const data = (await res.json().catch(() => ({}))) as {
    sent?: number;
    failed?: number;
    pruned?: number;
    error?: string;
    errors?: string[];
  };

  if (!res.ok) {
    return {
      ok: false,
      sent: data.sent ?? 0,
      failed: data.failed ?? 0,
      pruned: data.pruned ?? 0,
      error: data.error ?? data.errors?.[0] ?? 'Failed to send test push notification.',
    };
  }

  return {
    ok: (data.sent ?? 0) > 0,
    sent: data.sent ?? 0,
    failed: data.failed ?? 0,
    pruned: data.pruned ?? 0,
    error: data.errors?.[0],
  };
}
