import { redirect } from 'next/navigation';
import { getCurrentUserWithProfile } from '@/lib/auth';
import { createClient } from '@/lib/supabase/server';
import { AppShell } from '@/components/app-shell';
import { UserDashboardClient } from '@/components/user-dashboard-client';
import type { MonitoredAccount, MonitoringLog, NotificationItem } from '@/types/database';

export const instant = false;

export default async function DashboardPage() {
  const session = await getCurrentUserWithProfile();
  if (!session) redirect('/login');

  const supabase = await createClient();

  // Column-level RLS prevents selecting encrypted_credentials; explicitly omit it
  const { data: accounts } = await supabase
    .from('monitored_accounts')
    .select(
      'id, user_id, account_identifier, target_url, verification_method, status, monitoring_enabled, last_checked_at, last_verified_at, last_status_change_at, consecutive_failures, last_error, metadata, created_at, updated_at'
    )
    .eq('user_id', session.userId)
    .order('created_at', { ascending: false });

  const { data: logs } = await supabase
    .from('monitoring_logs')
    .select('*, monitored_accounts(account_identifier, target_url)')
    .order('checked_at', { ascending: false })
    .limit(20);

  const { data: notifications } = await supabase
    .from('notifications')
    .select('*')
    .eq('user_id', session.userId)
    .order('created_at', { ascending: false })
    .limit(5);

  return (
    <AppShell profile={session.profile}>
      <UserDashboardClient
        userId={session.userId}
        initialAccounts={(accounts ?? []) as MonitoredAccount[]}
        initialLogs={(logs ?? []) as MonitoringLog[]}
        initialNotifications={(notifications ?? []) as NotificationItem[]}
      />
    </AppShell>
  );
}
