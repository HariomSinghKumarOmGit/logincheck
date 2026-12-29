import { Pool, type QueryResult, type QueryResultRow } from 'pg';

declare global {
  var __apPgPool: Pool | undefined;
  var __apSchemaReady: Promise<void> | undefined;
}

function getConnectionString(): string {
  const url =
    process.env.POSTGRES_URL ||
    process.env.DATABASE_URL ||
    process.env.POSTGRES_PRISMA_URL ||
    process.env.POSTGRES_URL_NON_POOLING ||
    process.env.LOGINCHECK_WIN_POSTGRES_URL ||
    process.env.LOGINCHECK_WIN_POSTGRES_PRISMA_URL ||
    process.env.LOGINCHECK_WIN_POSTGRES_URL_NON_POOLING;

  if (!url) {
    throw new Error(
      'Missing database connection string. Set POSTGRES_URL or DATABASE_URL in your environment variables.'
    );
  }
  return url;
}

export function isDatabaseConfigured(): boolean {
  return Boolean(
    process.env.POSTGRES_URL ||
      process.env.DATABASE_URL ||
      process.env.POSTGRES_PRISMA_URL ||
      process.env.POSTGRES_URL_NON_POOLING ||
      process.env.LOGINCHECK_WIN_POSTGRES_URL ||
      process.env.LOGINCHECK_WIN_POSTGRES_PRISMA_URL ||
      process.env.LOGINCHECK_WIN_POSTGRES_URL_NON_POOLING
  );
}

export function getPool(): Pool {
  if (!globalThis.__apPgPool) {
    const rawUrl = getConnectionString();
    const isLocal = rawUrl.includes('localhost') || rawUrl.includes('127.0.0.1');
    let connectionString = rawUrl;
    if (!isLocal) {
      try {
        const parsed = new URL(rawUrl);
        parsed.searchParams.delete('sslmode');
        connectionString = parsed.toString();
      } catch {
        connectionString = rawUrl;
      }
    }

    globalThis.__apPgPool = new Pool({
      connectionString,
      max: 10,
      connectionTimeoutMillis: 8000,
      idleTimeoutMillis: 20000,
      query_timeout: 15000,
      keepAlive: true,
      ssl: isLocal ? undefined : { rejectUnauthorized: false },
    });
    globalThis.__apPgPool.on('error', (err) => {
      console.error('[DB] Unexpected idle pool client error:', err);
    });
  }
  return globalThis.__apPgPool;
}

export async function ensureSchema(): Promise<void> {
  if (!globalThis.__apSchemaReady) {
    globalThis.__apSchemaReady = (async () => {
      const pool = getPool();
      await pool.query(`
        create extension if not exists pgcrypto;

        create table if not exists public.profiles (
          id uuid primary key default gen_random_uuid(),
          email text unique not null,
          full_name text not null default '',
          password_hash text,
          role text not null default 'user' check (role in ('admin', 'user')),
          monitoring_enabled boolean not null default true,
          created_at timestamptz not null default now(),
          updated_at timestamptz not null default now()
        );

        alter table public.profiles add column if not exists password_hash text;

        create table if not exists public.monitored_accounts (
          id uuid primary key default gen_random_uuid(),
          user_id uuid not null references public.profiles(id) on delete cascade,
          account_identifier text not null,
          target_url text not null,
          verification_method text not null default 'json_api'
            check (verification_method in ('http_status', 'json_api', 'custom_webhook')),
          encrypted_credentials text,
          status text not null default 'UNKNOWN'
            check (status in ('ACTIVE', 'BLOCKED', 'UNKNOWN', 'CHECKING')),
          monitoring_enabled boolean not null default true,
          last_checked_at timestamptz,
          last_verified_at timestamptz,
          last_status_change_at timestamptz,
          consecutive_failures integer not null default 0,
          last_error text,
          metadata jsonb not null default '{}'::jsonb,
          created_at timestamptz not null default now(),
          updated_at timestamptz not null default now()
        );

        create table if not exists public.monitoring_logs (
          id uuid primary key default gen_random_uuid(),
          account_id uuid not null references public.monitored_accounts(id) on delete cascade,
          run_id uuid,
          previous_status text check (previous_status in ('ACTIVE', 'BLOCKED', 'UNKNOWN', 'CHECKING')),
          status text not null check (status in ('ACTIVE', 'BLOCKED', 'UNKNOWN', 'CHECKING')),
          status_changed boolean not null default false,
          response_time_ms integer,
          http_status integer,
          message text,
          checked_at timestamptz not null default now()
        );

        create table if not exists public.notifications (
          id uuid primary key default gen_random_uuid(),
          user_id uuid not null references public.profiles(id) on delete cascade,
          account_id uuid references public.monitored_accounts(id) on delete set null,
          title text not null,
          message text not null,
          type text not null default 'SYSTEM'
            check (type in ('ACTIVE', 'BLOCKED', 'UNKNOWN', 'SYSTEM')),
          is_read boolean not null default false,
          dedupe_key text,
          created_at timestamptz not null default now()
        );

        create table if not exists public.push_subscriptions (
          id uuid primary key default gen_random_uuid(),
          user_id uuid references public.profiles(id) on delete cascade,
          endpoint text unique not null,
          p256dh text not null,
          auth text not null,
          user_agent text,
          scope text not null default 'account',
          enabled boolean not null default true,
          created_at timestamptz not null default now(),
          updated_at timestamptz not null default now()
        );

        alter table public.push_subscriptions alter column user_id drop not null;
        alter table public.push_subscriptions add column if not exists scope text not null default 'account';

        create table if not exists public.monitoring_settings (
          id integer primary key default 1 check (id = 1),
          default_target_url text not null default 'https://example.com/api/account-status',
          interval_seconds integer not null default 60 check (interval_seconds >= 30),
          request_timeout_ms integer not null default 10000 check (request_timeout_ms >= 1000),
          max_retries integer not null default 2 check (max_retries >= 0 and max_retries <= 5),
          concurrency_limit integer not null default 5 check (concurrency_limit >= 1 and concurrency_limit <= 20),
          is_paused boolean not null default false,
          last_run_at timestamptz,
          next_run_at timestamptz,
          last_run_status text not null default 'IDLE'
            check (last_run_status in ('IDLE', 'RUNNING', 'SUCCESS', 'PARTIAL_FAILURE', 'FAILED')),
          last_run_duration_ms integer,
          last_run_summary jsonb not null default '{}'::jsonb,
          lock_owner text,
          lock_expires_at timestamptz,
          updated_at timestamptz not null default now()
        );

        alter table public.monitoring_settings alter column interval_seconds set default 60;

        insert into public.monitoring_settings (id)
        values (1)
        on conflict (id) do nothing;

        create table if not exists public.schema_migrations (
          name text primary key,
          applied_at timestamptz not null default now()
        );

        do $$
        begin
          if not exists (
            select 1 from public.schema_migrations where name = 'default_interval_60'
          ) then
            update public.monitoring_settings
            set interval_seconds = 60,
                updated_at = now()
            where id = 1 and interval_seconds = 120;

            insert into public.schema_migrations (name) values ('default_interval_60');
          end if;
        end $$;

        create table if not exists public.refill_monitor_state (
          id integer primary key default 1 check (id = 1),
          ids jsonb not null default '["22187128", "2338464"]'::jsonb,
          amount integer not null default 1000,
          interval_seconds integer not null default 20,
          cloud_enabled boolean not null default true,
          cycle_count integer not null default 0,
          alert_count integer not null default 0,
          last_cycle_at timestamptz,
          next_cycle_at timestamptz,
          last_source text,
          last_error text,
          latest_alert jsonb,
          encrypted_storage_state text,
          session_updated_at timestamptz,
          encrypted_login_credentials text,
          login_hint text,
          credentials_updated_at timestamptz,
          updated_at timestamptz not null default now()
        );

        alter table public.refill_monitor_state add column if not exists encrypted_login_credentials text;
        alter table public.refill_monitor_state add column if not exists login_hint text;
        alter table public.refill_monitor_state add column if not exists credentials_updated_at timestamptz;
        alter table public.refill_monitor_state add column if not exists last_login_at timestamptz;
        alter table public.refill_monitor_state alter column interval_seconds set default 20;

        do $$
        begin
          if not exists (
            select 1 from public.schema_migrations where name = 'refill_default_interval_20'
          ) then
            update public.refill_monitor_state
            set interval_seconds = 20,
                updated_at = now()
            where id = 1 and interval_seconds = 60;

            insert into public.schema_migrations (name) values ('refill_default_interval_20');
          end if;
        end $$;

        insert into public.refill_monitor_state (id)
        values (1)
        on conflict (id) do nothing;

        create table if not exists public.refill_monitor_logs (
          id uuid primary key default gen_random_uuid(),
          cycle integer not null,
          player_id text not null,
          amount integer not null,
          outcome text not null,
          message text not null,
          source text not null default 'local',
          created_at timestamptz not null default now()
        );

        create index if not exists idx_refill_monitor_logs_created_at
          on public.refill_monitor_logs(created_at desc);

        create index if not exists idx_profiles_role on public.profiles(role);
        create index if not exists idx_profiles_email on public.profiles(email);
        create index if not exists idx_monitored_accounts_user_id on public.monitored_accounts(user_id);
        create index if not exists idx_monitored_accounts_status on public.monitored_accounts(status);
        create index if not exists idx_monitored_accounts_enabled on public.monitored_accounts(monitoring_enabled);
        create index if not exists idx_monitoring_logs_account_id_checked_at
          on public.monitoring_logs(account_id, checked_at desc);
        create index if not exists idx_notifications_user_id_created_at
          on public.notifications(user_id, created_at desc);
        create unique index if not exists idx_notifications_dedupe_key
          on public.notifications(user_id, dedupe_key) where dedupe_key is not null;
        create index if not exists idx_push_subscriptions_user_id on public.push_subscriptions(user_id);
      `);
    })().catch((err) => {
      globalThis.__apSchemaReady = undefined;
      throw err;
    });
  }
  await globalThis.__apSchemaReady;
}

export async function dbQuery<T extends QueryResultRow = QueryResultRow>(
  text: string,
  params?: unknown[]
): Promise<QueryResult<T>> {
  await ensureSchema();
  return getPool().query<T>(text, params);
}
