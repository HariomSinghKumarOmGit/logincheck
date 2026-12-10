'use client';

import * as React from 'react';
import { Bell, BellOff, Send, Smartphone, CheckCircle2, AlertTriangle } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  disablePushNotifications,
  enablePushNotifications,
  getPushStatus,
  isPushExplicitlyDisabled,
  sendTestWebPush,
  type PushStatusResult,
} from '@/lib/push-client';
import type { PushScope } from '@/types/database';

export function PushManager({ scope = 'account' }: { scope?: PushScope }) {
  const [status, setStatus] = React.useState<PushStatusResult | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [testing, setTesting] = React.useState(false);
  const [feedback, setFeedback] = React.useState<string | null>(null);

  const refreshState = React.useCallback(async () => {
    let next = await getPushStatus(scope);

    if (
      next.supported &&
      next.permission === 'granted' &&
      next.vapidConfigured &&
      !next.isSubscribed &&
      !isPushExplicitlyDisabled(scope)
    ) {
      const syncResult = await enablePushNotifications({
        scope,
        requestPermission: false,
      });
      if (syncResult.ok) {
        next = await getPushStatus(scope);
      }
    }

    setStatus(next);
  }, [scope]);

  React.useEffect(() => {
    queueMicrotask(() => {
      void refreshState();
    });
  }, [refreshState]);

  const handleEnable = async () => {
    setLoading(true);
    setFeedback(null);
    try {
      const result = await enablePushNotifications({
        scope,
        requestPermission: true,
      });
      await refreshState();
      if (!result.ok) {
        setFeedback(result.error ?? 'Failed to enable push notifications.');
      } else {
        setFeedback(
          'Push notifications enabled for this device. Alerts will appear natively even when this tab is closed.'
        );
      }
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
      await disablePushNotifications(scope);
      await refreshState();
      setFeedback('Push notifications disabled on this device.');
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
      const targetUrl = scope === 'admin' ? '/admin' : scope === 'refill' ? '/refill-monitor' : '/dashboard';
      const result = await sendTestWebPush({
        url: targetUrl,
        endpoint: status?.endpoint,
      });
      if (!result.ok) {
        setFeedback(result.error ?? 'Failed to send test push notification.');
      } else {
        setFeedback(
          `Test push sent to ${result.sent} device(s). Native OS notification should appear immediately.`
        );
      }
    } catch {
      setFeedback('Network error while sending test push.');
    } finally {
      setTesting(false);
    }
  };

  const supported = status?.supported ?? true;
  const permission = status?.permission ?? 'default';
  const isSubscribed = status?.isSubscribed ?? false;
  const deviceCount = status?.deviceCount ?? 0;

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
              Receive instant native browser alerts when status changes are detected, even when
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
            <span>
              {status?.unsupportedReason ??
                'Web Push is not supported in this browser or context (requires HTTPS).'}
            </span>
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

        {status && status.supported && !status.vapidConfigured && (
          <p className="text-xs text-amber-600 dark:text-amber-400">
            VAPID keys are not configured on the server yet (set NEXT_PUBLIC_VAPID_PUBLIC_KEY and
            VAPID_PRIVATE_KEY).
          </p>
        )}

        {feedback && <p className="text-xs text-muted-foreground">{feedback}</p>}
      </CardContent>
    </Card>
  );
}
