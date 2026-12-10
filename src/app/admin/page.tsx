import { getCurrentUserWithProfile } from '@/lib/auth';
import { createAdminClient } from '@/lib/supabase/admin';
import { AppShell } from '@/components/app-shell';
import { AdminDashboardClient } from '@/components/admin-dashboard-client';
import type {
  MonitoredAccount,
  MonitoringLog,
  MonitoringSettings,
  Profile,
} from '@/types/database';

export const instant = false;

export default async function AdminPage() {
  const session = await getCurrentUserWithProfile();
  const activeProfile: Profile = session?.profile ?? {
    id: 'public-admin',
    email: 'admin@accountpulse.local',
    full_name: 'Admin Console',
    role: 'admin',
    monitoring_enabled: true,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };

  const admin = createAdminClient();

  const [{ data: profiles }, { data: accounts }, { data: logs }, { data: settings }] =
    await Promise.all([
      admin.from('profiles').select('*').order('created_at', { ascending: false }),
      admin
        .from('monitored_accounts')
        .select(
          'id, user_id, account_identifier, target_url, verification_method, status, monitoring_enabled, last_checked_at, last_verified_at, last_status_change_at, consecutive_failures, last_error, metadata, created_at, updated_at, encrypted_credentials, profiles(id, email, full_name, monitoring_enabled)'
        )
        .order('created_at', { ascending: false }),
      admin
        .from('monitoring_logs')
        .select('*, monitored_accounts(account_identifier, target_url)')
        .order('checked_at', { ascending: false })
        .limit(50),
      admin.from('monitoring_settings').select('*').eq('id', 1).single(),
    ]);

  const sanitizedAccounts = (accounts ?? []).map((row) => {
    const { encrypted_credentials, ...rest } = row;
    return {
      ...rest,
      has_credentials: Boolean(encrypted_credentials),
    } as unknown as MonitoredAccount;
  });

  const accountsByUser = new Map<string, MonitoredAccount[]>();
  for (const acc of sanitizedAccounts) {
    const list = accountsByUser.get(acc.user_id) ?? [];
    list.push(acc);
    accountsByUser.set(acc.user_id, list);
  }

  const enrichedUsers = ((profiles ?? []) as Profile[]).map((p) => ({
    ...p,
    accounts: accountsByUser.get(p.id) ?? [],
  }));

  const fallbackSettings: MonitoringSettings = (settings as MonitoringSettings) ?? {
    id: 1,
    default_target_url: 'https://example.com/api/account-status',
    interval_seconds: 120,
    request_timeout_ms: 10000,
    max_retries: 2,
    concurrency_limit: 5,
    is_paused: false,
    last_run_at: null,
    next_run_at: null,
    last_run_status: 'IDLE',
    last_run_duration_ms: null,
    last_run_summary: {},
    lock_owner: null,
    lock_expires_at: null,
    updated_at: new Date().toISOString(),
  };

  return (
    <AppShell profile={activeProfile}>
      <AdminDashboardClient
        initialUsers={enrichedUsers}
        initialAccounts={sanitizedAccounts}
        initialLogs={(logs ?? []) as MonitoringLog[]}
        initialSettings={fallbackSettings}
      />
    </AppShell>
  );
}
