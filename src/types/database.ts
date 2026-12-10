export type UserRole = 'admin' | 'user';

export type AccountStatus = 'ACTIVE' | 'BLOCKED' | 'UNKNOWN' | 'CHECKING';

export type VerificationMethod = 'http_status' | 'json_api' | 'custom_webhook';

export type NotificationType = 'ACTIVE' | 'BLOCKED' | 'UNKNOWN' | 'SYSTEM';

export type RunStatus = 'IDLE' | 'RUNNING' | 'SUCCESS' | 'PARTIAL_FAILURE' | 'FAILED';

export interface Profile {
  id: string;
  email: string;
  full_name: string;
  role: UserRole;
  monitoring_enabled: boolean;
  created_at: string;
  updated_at: string;
}

export interface MonitoredAccount {
  id: string;
  user_id: string;
  account_identifier: string;
  target_url: string;
  verification_method: VerificationMethod;
  status: AccountStatus;
  monitoring_enabled: boolean;
  last_checked_at: string | null;
  last_verified_at: string | null;
  last_status_change_at: string | null;
  consecutive_failures: number;
  last_error: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
  updated_at: string;
  has_credentials?: boolean;
  profiles?: Pick<Profile, 'id' | 'email' | 'full_name' | 'monitoring_enabled'>;
}

export interface MonitoredAccountWithCredentials extends MonitoredAccount {
  encrypted_credentials: string | null;
}

export interface AccountCredentials {
  username?: string;
  password?: string;
  apiKey?: string;
  bearerToken?: string;
  customHeaders?: Record<string, string>;
}

export interface MonitoringLog {
  id: string;
  account_id: string;
  run_id: string | null;
  previous_status: AccountStatus | null;
  status: AccountStatus;
  status_changed: boolean;
  response_time_ms: number | null;
  http_status: number | null;
  message: string | null;
  checked_at: string;
  monitored_accounts?: Pick<MonitoredAccount, 'account_identifier' | 'target_url'>;
}

export interface NotificationItem {
  id: string;
  user_id: string;
  account_id: string | null;
  title: string;
  message: string;
  type: NotificationType;
  is_read: boolean;
  dedupe_key: string | null;
  created_at: string;
}

export type PushScope = 'account' | 'admin' | 'refill';

export interface PushSubscriptionRecord {
  id: string;
  user_id: string | null;
  endpoint: string;
  p256dh: string;
  auth: string;
  user_agent: string | null;
  scope?: PushScope;
  enabled: boolean;
  created_at: string;
  updated_at: string;
}

export interface MonitoringSettings {
  id: number;
  default_target_url: string;
  interval_seconds: number;
  request_timeout_ms: number;
  max_retries: number;
  concurrency_limit: number;
  is_paused: boolean;
  last_run_at: string | null;
  next_run_at: string | null;
  last_run_status: RunStatus;
  last_run_duration_ms: number | null;
  last_run_summary: {
    total?: number;
    active?: number;
    blocked?: number;
    unknown?: number;
    notificationsSent?: number;
    trigger?: string;
    error?: string;
  };
  lock_owner: string | null;
  lock_expires_at: string | null;
  updated_at: string;
}
