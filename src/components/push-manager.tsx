'use client';

import * as React from 'react';
import { Bell, BellOff, Send, Smartphone, CheckCircle2, AlertTriangle } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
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

export function PushManager() {
  const [supported, setSupported] = React.useState(true);
  const [permission, setPermission] = React.useState<NotificationPermission>('default');
  const [isSubscribed, setIsSubscribed] = React.useState(false);
  const [deviceCount, setDeviceCount] = React.useState(0);
  const [loading, setLoading] = React.useState(false);
  const [testing, setTesting] = React.useState(false);
  const [feedback, setFeedback] = React.useState<string | null>(null);

  const refreshState = React.useCallback(async () => {
    if (
      typeof window === 'undefined' ||
      !('serviceWorker' in navigator) ||
      !('PushManager' in window) ||
      !('Notification' in window)
    ) {
      setSupported(false);
      return;
    }

    setPermission(Notification.permission);

    try {
      const reg = await navigator.serviceWorker.register('/sw.js');
      const sub = await reg.pushManager.getSubscription();
      setIsSubscribed(Boolean(sub));

      const res = await fetch('/api/push/subscribe');
      if (res.ok) {
        const data = await res.json();
        const enabledSubs = (data.subscriptions ?? []).filter(
          (s: { enabled: boolean }) => s.enabled
        );
        setDeviceCount(enabledSubs.length);
      }
    } catch {
      // Ignore registration error on unsupported environments
    }
  }, []);

  React.useEffect(() => {
    queueMicrotask(() => {
      void refreshState();
    });
  }, [refreshState]);

  const handleEnable = async () => {
    setLoading(true);
    setFeedback(null);
    try {
      const vapidKey = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY;
      if (!vapidKey) {
        setFeedback('VAPID public key is not configured on this deployment.');
        return;
      }

      const perm = await Notification.requestPermission();
      setPermission(perm);
      if (perm !== 'granted') {
        setFeedback('Notification permission was not granted.');
        return;
      }

      const reg = await navigator.serviceWorker.register('/sw.js');
      await navigator.serviceWorker.ready;

      let sub = await reg.pushManager.getSubscription();
      if (!sub) {
        sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(vapidKey),
        });
      }

      const json = sub.toJSON();
      const res = await fetch('/api/push/subscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          endpoint: json.endpoint,
          keys: json.keys,
        }),
      });

      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        setFeedback(err.error ?? 'Failed to save push subscription.');
        return;
      }

      setIsSubscribed(true);
      setFeedback('Push notifications enabled for this device.');
      await refreshState();
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : 'Failed to enable push notifications.');
    } finally {
      setLoading(false);
    }
  };

  const handleDisable = async () => {
    setLoading(true);
    setFeedback(null);
    try {
      const reg = await navigator.serviceWorker.getRegistration('/sw.js');
      const sub = await reg?.pushManager.getSubscription();
      const endpoint = sub?.endpoint;

      if (sub) {
        await sub.unsubscribe();
      }

      await fetch('/api/push/subscribe', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpoint }),
      });

      setIsSubscribed(false);
      setFeedback('Push notifications disabled on this device.');
      await refreshState();
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : 'Failed to disable push notifications.');
    } finally {
      setLoading(false);
    }
  };

  const handleTestPush = async () => {
    setTesting(true);
    setFeedback(null);
    try {
      const res = await fetch('/api/push/test', { method: 'POST' });
      const data = await res.json();
      if (!res.ok) {
        setFeedback(data.error ?? 'Failed to send test notification.');
      } else {
        setFeedback(`Test push sent to ${data.sent ?? 0} device(s).`);
      }
    } catch {
      setFeedback('Network error while sending test push.');
    } finally {
      setTesting(false);
    }
  };

  return (
    <Card>
      <CardHeader>
        <div className="flex items-center justify-between gap-4">
          <div>
            <CardTitle className="flex items-center gap-2">
              <Bell className="h-4 w-4 text-emerald-500" />
              Web Push Notifications
            </CardTitle>
            <CardDescription className="mt-1">
              Receive instant browser alerts when an account becomes ACTIVE or BLOCKED, even when
              this tab is closed.
            </CardDescription>
          </div>
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <Smartphone className="h-4 w-4" />
            <span>{deviceCount} active device(s)</span>
          </div>
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        {!supported ? (
          <div className="flex items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-sm text-amber-700 dark:text-amber-300">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <span>Web Push is not supported in this browser or context (requires HTTPS).</span>
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-3">
            {isSubscribed ? (
              <>
                <div className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500/10 px-3 py-1.5 text-xs font-medium text-emerald-700 dark:text-emerald-400">
                  <CheckCircle2 className="h-4 w-4" />
                  Subscribed ({permission})
                </div>
                <Button variant="outline" size="sm" onClick={handleTestPush} disabled={testing}>
                  <Send className="h-3.5 w-3.5" />
                  {testing ? 'Sending...' : 'Send Test Push'}
                </Button>
                <Button variant="ghost" size="sm" onClick={handleDisable} disabled={loading}>
                  <BellOff className="h-3.5 w-3.5" />
                  Disable This Device
                </Button>
              </>
            ) : (
              <Button size="sm" onClick={handleEnable} disabled={loading}>
                <Bell className="h-3.5 w-3.5" />
                {loading ? 'Enabling...' : 'Enable Push Notifications'}
              </Button>
            )}
          </div>
        )}

        {feedback && <p className="text-xs text-muted-foreground">{feedback}</p>}
      </CardContent>
    </Card>
  );
}
