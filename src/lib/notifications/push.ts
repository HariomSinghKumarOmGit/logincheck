import { sendNotification, setVapidDetails } from 'web-push';
import { createAdminClient } from '@/lib/supabase/admin';
import type { PushSubscriptionRecord } from '@/types/database';

let vapidConfigured = false;

function ensureVapidConfigured(): boolean {
  if (vapidConfigured) return true;

  const publicKey = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY;
  const privateKey = process.env.VAPID_PRIVATE_KEY;
  const subject = process.env.VAPID_SUBJECT || 'mailto:admin@example.com';

  if (!publicKey || !privateKey) {
    return false;
  }

  setVapidDetails(subject, publicKey, privateKey);
  vapidConfigured = true;
  return true;
}

export interface PushPayload {
  title: string;
  body: string;
  tag?: string;
  url?: string;
  type?: string;
  accountId?: string;
}

export async function sendWebPushToUsers(
  userIds: string[],
  payload: PushPayload
): Promise<{ sent: number; failed: number; pruned: number }> {
  if (userIds.length === 0 || !ensureVapidConfigured()) {
    return { sent: 0, failed: 0, pruned: 0 };
  }

  const admin = createAdminClient();
  const { data: subscriptions, error } = await admin
    .from('push_subscriptions')
    .select('*')
    .in('user_id', userIds)
    .eq('enabled', true);

  if (error || !subscriptions || subscriptions.length === 0) {
    return { sent: 0, failed: 0, pruned: 0 };
  }

  let sent = 0;
  let failed = 0;
  const expiredIds: string[] = [];

  const body = JSON.stringify({
    title: payload.title,
    body: payload.body,
    tag: payload.tag ?? 'account-status',
    url: payload.url ?? '/dashboard',
    type: payload.type ?? 'SYSTEM',
    accountId: payload.accountId,
    timestamp: Date.now(),
  });

  await Promise.allSettled(
    (subscriptions as PushSubscriptionRecord[]).map(async (sub) => {
      try {
        await sendNotification(
          {
            endpoint: sub.endpoint,
            keys: {
              p256dh: sub.p256dh,
              auth: sub.auth,
            },
          },
          body,
          { TTL: 60 * 60 }
        );
        sent += 1;
      } catch (err: unknown) {
        const statusCode =
          typeof err === 'object' && err !== null && 'statusCode' in err
            ? (err as { statusCode?: number }).statusCode
            : undefined;

        if (statusCode === 404 || statusCode === 410) {
          expiredIds.push(sub.id);
        } else {
          failed += 1;
        }
      }
    })
  );

  if (expiredIds.length > 0) {
    await admin.from('push_subscriptions').delete().in('id', expiredIds);
  }

  return { sent, failed, pruned: expiredIds.length };
}
