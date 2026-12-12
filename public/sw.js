self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', (event) => {
  let payload = {
    title: 'Account Status Updated',
    body: 'An account status alert was detected.',
    tag: `account-status-${Date.now()}`,
    url: '/dashboard',
    type: 'SYSTEM',
    timestamp: Date.now(),
  };

  if (event.data) {
    try {
      const parsed = event.data.json();
      if (parsed && typeof parsed === 'object') {
        payload = { ...payload, ...parsed };
      }
    } catch {
      const text = event.data.text();
      if (text) payload.body = text;
    }
  }

  const options = {
    body: payload.body,
    icon: '/icon-192x192.png',
    badge: '/icon-192x192.png',
    tag: payload.tag,
    renotify: true,
    silent: false,
    vibrate: [400, 150, 400, 150, 400],
    requireInteraction:
      payload.type === 'ACTIVE' || payload.type === 'BLOCKED' || payload.type === 'TEST',
    actions: [
      { action: 'open', title: 'Open & Sound Hooter' },
      { action: 'dismiss', title: 'Dismiss' },
    ],
    timestamp: typeof payload.timestamp === 'number' ? payload.timestamp : Date.now(),
    data: {
      url: payload.url || '/dashboard',
      type: payload.type,
    },
  };

  const notifyPromise = self.registration.showNotification(payload.title, options);
  const broadcastPromise = self.clients
    .matchAll({ type: 'window', includeUncontrolled: true })
    .then((clientList) => {
      for (const client of clientList) {
        client.postMessage({ type: 'PUSH_RECEIVED', payload });
      }
    })
    .catch(() => {});

  event.waitUntil(Promise.all([notifyPromise, broadcastPromise]));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  if (event.action === 'dismiss') {
    return;
  }
  const rawTarget = event.notification.data?.url || '/dashboard';
  const targetUrl = new URL(rawTarget, self.location.origin);

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (clientList) => {
      for (const client of clientList) {
        try {
          const clientUrl = new URL(client.url);
          if (clientUrl.origin === targetUrl.origin && clientUrl.pathname === targetUrl.pathname) {
            return client.focus();
          }
        } catch {
          // Ignore malformed client URL
        }
      }

      for (const client of clientList) {
        if ('focus' in client) {
          await client.focus();
          if ('navigate' in client) {
            await client.navigate(targetUrl.href).catch(() => {});
          }
          return client;
        }
      }

      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl.href);
      }
    })
  );
});

self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil(
    (async () => {
      let options = event.oldSubscription?.options;
      if (!options?.applicationServerKey) {
        const res = await fetch('/api/push/subscribe').catch(() => null);
        const data = res && res.ok ? await res.json().catch(() => null) : null;
        if (data?.vapidPublicKey) {
          const padding = '='.repeat((4 - (data.vapidPublicKey.length % 4)) % 4);
          const base64 = (data.vapidPublicKey + padding).replace(/-/g, '+').replace(/_/g, '/');
          const rawData = atob(base64);
          const keyBytes = new Uint8Array(rawData.length);
          for (let i = 0; i < rawData.length; i += 1) {
            keyBytes[i] = rawData.charCodeAt(i);
          }
          options = { userVisibleOnly: true, applicationServerKey: keyBytes };
        }
      }
      if (!options?.applicationServerKey) return;

      const newSub = await self.registration.pushManager.subscribe(options);
      const json = newSub.toJSON();
      await fetch('/api/push/subscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          endpoint: json.endpoint,
          keys: json.keys,
        }),
      });
    })().catch(() => {})
  );
});
