import { dbQuery } from '@/lib/db';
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

  // Fetch all admin user IDs so admins also receive status change alerts
  const { rows: admins } = await dbQuery<{ id: string }>(
    `select id from public.profiles where role = 'admin'`
  );

  const recipientSet = new Set<string>([account.user_id]);
  for (const a of admins) {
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

  const insertedUserIds: string[] = [];
  for (const uid of recipientIds) {
    const msg = uid === account.user_id ? userMessage : adminMessage;
    try {
      const res = await dbQuery<{ user_id: string }>(
        `insert into public.notifications (user_id, account_id, title, message, type, is_read, dedupe_key)
         values ($1, $2, $3, $4, $5, false, $6)
         on conflict (user_id, dedupe_key) where dedupe_key is not null do nothing
         returning user_id`,
        [uid, account.id, title, msg, type, dedupeKey]
      );
      if (res.rows[0]?.user_id) {
        insertedUserIds.push(res.rows[0].user_id);
      }
    } catch (err) {
      console.error('[Notifications] Failed to insert notification row:', err);
    }
  }

  if (insertedUserIds.length === 0) {
    return 0;
  }

  // Send Web Push to assigned user and admins (including public-admin scope) separately
  const assignedIncluded = insertedUserIds.includes(account.user_id);
  const adminOnlyIds = insertedUserIds.filter((id) => id !== account.user_id);
  const pushTagSuffix = Date.now();

  await Promise.all([
    assignedIncluded
      ? sendWebPushToUsers([account.user_id], {
          title,
          body: userMessage,
          tag: `account-${account.id}-${newStatus}-${pushTagSuffix}`,
          url: '/dashboard',
          type,
          accountId: account.id,
        })
      : Promise.resolve(),
    sendWebPushToUsers(
      adminOnlyIds,
      {
        title,
        body: adminMessage,
        tag: `account-${account.id}-${newStatus}-${pushTagSuffix}`,
        url: '/admin',
        type,
        accountId: account.id,
      },
      { includeAdminScope: true }
    ),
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
