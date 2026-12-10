import { createAdminClient } from '@/lib/supabase/admin';
import { sendWebPushToUsers } from '@/lib/notifications/push';
import { optionalChannels } from '@/lib/notifications/channels';
import type { AccountStatus, MonitoredAccount, NotificationType } from '@/types/database';

interface DispatchParams {
  account: Pick<MonitoredAccount, 'id' | 'user_id' | 'account_identifier'>;
  previousStatus: AccountStatus;
  newStatus: AccountStatus;
  runId: string;
}

/**
 * Dispatches in-app Realtime notifications, Web Push notifications, and any enabled
 * optional channels when an account transitions to ACTIVE or BLOCKED.
 */
export async function dispatchStatusChangeNotifications({
  account,
  previousStatus,
  newStatus,
  runId,
}: DispatchParams): Promise<number> {
  // Never send duplicate ACTIVE notifications when already ACTIVE
  if (newStatus === 'ACTIVE' && previousStatus === 'ACTIVE') {
    return 0;
  }
  if (newStatus === 'BLOCKED' && previousStatus === 'BLOCKED') {
    return 0;
  }
  if (newStatus !== 'ACTIVE' && newStatus !== 'BLOCKED') {
    return 0;
  }

  const admin = createAdminClient();

  // Fetch all admin user IDs so admins also receive status change alerts
  const { data: admins } = await admin
    .from('profiles')
    .select('id')
    .eq('role', 'admin');

  const recipientSet = new Set<string>([account.user_id]);
  for (const a of admins ?? []) {
    if (a.id) recipientSet.add(a.id);
  }
  const recipientIds = Array.from(recipientSet);

  const title = 'Account Status Updated';
  const userMessage =
    newStatus === 'ACTIVE'
      ? `Your assigned account (${account.account_identifier}) is now ACTIVE.`
      : `Your assigned account (${account.account_identifier}) is currently BLOCKED.`;

  const adminMessage =
    newStatus === 'ACTIVE'
      ? `Account ${account.account_identifier} transitioned from ${previousStatus} to ACTIVE.`
      : `Account ${account.account_identifier} is now BLOCKED (was ${previousStatus}).`;

  const type: NotificationType = newStatus;
  const dedupeKey = `${runId}:${account.id}:${newStatus}`;

  const rows = recipientIds.map((uid) => ({
    user_id: uid,
    account_id: account.id,
    title,
    message: uid === account.user_id ? userMessage : adminMessage,
    type,
    is_read: false,
    dedupe_key: dedupeKey,
  }));

  // Upsert/ignore on (user_id, dedupe_key) guarantees notification deduplication
  const { data: inserted, error } = await admin
    .from('notifications')
    .upsert(rows, { onConflict: 'user_id,dedupe_key', ignoreDuplicates: true })
    .select('id, user_id');

  if (error) {
    console.error('[Notifications] Failed to insert notification rows:', error.message);
    return 0;
  }

  const insertedUserIds = (inserted ?? []).map((r) => r.user_id as string);
  if (insertedUserIds.length === 0) {
    return 0;
  }

  // Send Web Push to assigned user and admins separately so message matches role
  const assignedIncluded = insertedUserIds.includes(account.user_id);
  const adminOnlyIds = insertedUserIds.filter((id) => id !== account.user_id);

  await Promise.all([
    assignedIncluded
      ? sendWebPushToUsers([account.user_id], {
          title,
          body: userMessage,
          tag: `account-${account.id}-${newStatus}`,
          url: '/dashboard',
          type,
          accountId: account.id,
        })
      : Promise.resolve(),
    adminOnlyIds.length > 0
      ? sendWebPushToUsers(adminOnlyIds, {
          title,
          body: adminMessage,
          tag: `account-${account.id}-${newStatus}`,
          url: '/admin',
          type,
          accountId: account.id,
        })
      : Promise.resolve(),
    ...optionalChannels
      .filter((ch) => ch.isEnabled())
      .map((ch) =>
        ch.send({
          userIds: insertedUserIds,
          title,
          message: adminMessage,
          type,
          accountId: account.id,
        })
      ),
  ]);

  return insertedUserIds.length;
}
