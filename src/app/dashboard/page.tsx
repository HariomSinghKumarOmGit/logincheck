import { redirect } from 'next/navigation';
import { getCurrentUserWithProfile } from '@/lib/auth';
import { dbQuery } from '@/lib/db';
import { AppShell } from '@/components/app-shell';
import { UserDashboardClient } from '@/components/user-dashboard-client';
import type { MonitoredAccount, MonitoringLog, NotificationItem } from '@/types/database';

export const instant = false;

export default async function DashboardPage() {
  const session = await getCurrentUserWithProfile();
  if (!session) redirect('/login');

  const [accountsRes, logsRes, notificationsRes] = await Promise.all([
    dbQuery<MonitoredAccount>(
      `select id, user_id, account_identifier, target_url, verification_method, status,
              monitoring_enabled, last_checked_at, last_verified_at, last_status_change_at,
              consecutive_failures, last_error, metadata, created_at, updated_at
       from public.monitored_accounts
       where user_id = $1
       order by created_at desc`,
      [session.userId]
    ),
    dbQuery<MonitoringLog & { account_identifier: string | null; target_url: string | null }>(
      `select ml.*, ma.account_identifier, ma.target_url
       from public.monitoring_logs ml
       inner join public.monitored_accounts ma on ma.id = ml.account_id
       where ma.user_id = $1
       order by ml.checked_at desc
       limit 20`,
      [session.userId]
    ),
    dbQuery<NotificationItem>(
      `select * from public.notifications
       where user_id = $1
       order by created_at desc
       limit 5`,
      [session.userId]
    ),
  ]);

  const logs: MonitoringLog[] = logsRes.rows.map(({ account_identifier, target_url, ...rest }) => ({
    ...rest,
    monitored_accounts: account_identifier
      ? { account_identifier, target_url: target_url ?? '' }
      : undefined,
  }));

  return (
    <AppShell profile={session.profile}>
      <UserDashboardClient
        userId={session.userId}
        initialAccounts={accountsRes.rows}
        initialLogs={logs}
        initialNotifications={notificationsRes.rows}
      />
    </AppShell>
  );
}
