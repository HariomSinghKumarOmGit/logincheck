import { getCurrentUserWithProfile } from '@/lib/auth';
import { dbQuery, isDatabaseConfigured } from '@/lib/db';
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
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
  };

  let profiles: Profile[] = [];
  let sanitizedAccounts: MonitoredAccount[] = [];
  let logs: MonitoringLog[] = [];
  let settings: MonitoringSettings | null = null;

  if (isDatabaseConfigured()) {
    const [profilesRes, accountsRes, logsRes, settingsRes] = await Promise.all([
      dbQuery<Profile>(
        `select id, email, full_name, role, monitoring_enabled, created_at, updated_at
         from public.profiles
         order by created_at desc`
      ),
      dbQuery<
        MonitoredAccount & {
          encrypted_credentials: string | null;
          profile_id: string;
          profile_email: string;
          profile_full_name: string;
          profile_monitoring_enabled: boolean;
        }
      >(
        `select ma.id, ma.user_id, ma.account_identifier, ma.target_url, ma.verification_method,
                ma.status, ma.monitoring_enabled, ma.last_checked_at, ma.last_verified_at,
                ma.last_status_change_at, ma.consecutive_failures, ma.last_error, ma.metadata,
                ma.created_at, ma.updated_at, ma.encrypted_credentials,
                p.id as profile_id, p.email as profile_email, p.full_name as profile_full_name,
                p.monitoring_enabled as profile_monitoring_enabled
         from public.monitored_accounts ma
         left join public.profiles p on p.id = ma.user_id
         order by ma.created_at desc`
      ),
      dbQuery<
        MonitoringLog & {
          account_identifier: string | null;
          target_url: string | null;
        }
      >(
        `select ml.*, ma.account_identifier, ma.target_url
         from public.monitoring_logs ml
         left join public.monitored_accounts ma on ma.id = ml.account_id
         order by ml.checked_at desc
         limit 50`
      ),
      dbQuery<MonitoringSettings>(
        `select * from public.monitoring_settings where id = 1 limit 1`
      ),
    ]);

    profiles = profilesRes.rows;
    sanitizedAccounts = accountsRes.rows.map((row) => {
      const {
        encrypted_credentials,
        profile_id,
        profile_email,
        profile_full_name,
        profile_monitoring_enabled,
        ...rest
      } = row;
      return {
        ...rest,
        has_credentials: Boolean(encrypted_credentials),
        profiles: profile_id
          ? {
              id: profile_id,
              email: profile_email,
              full_name: profile_full_name,
              monitoring_enabled: profile_monitoring_enabled,
            }
          : undefined,
      };
    });
    logs = logsRes.rows.map(({ account_identifier, target_url, ...rest }) => ({
      ...rest,
      monitored_accounts: account_identifier
        ? { account_identifier, target_url: target_url ?? '' }
        : undefined,
    }));
    settings = settingsRes.rows[0] ?? null;
  }

  const accountsByUser = new Map<string, MonitoredAccount[]>();
  for (const acc of sanitizedAccounts) {
    const list = accountsByUser.get(acc.user_id) ?? [];
    list.push(acc);
    accountsByUser.set(acc.user_id, list);
  }

  const enrichedUsers = profiles.map((p) => ({
    ...p,
    accounts: accountsByUser.get(p.id) ?? [],
  }));

  const fallbackSettings: MonitoringSettings = settings ?? {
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
    updated_at: '2026-01-01T00:00:00.000Z',
  };

  return (
    <AppShell profile={activeProfile}>
      <AdminDashboardClient
        initialUsers={enrichedUsers}
        initialAccounts={sanitizedAccounts}
        initialLogs={logs}
        initialSettings={fallbackSettings}
      />
    </AppShell>
  );
}
