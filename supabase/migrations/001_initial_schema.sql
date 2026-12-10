-- ============================================================================
-- Cloud-Based Automated Account Status Monitoring System
-- Migration: 001_initial_schema.sql
-- ============================================================================

-- Enable required extensions
create extension if not exists pgcrypto;

-- ----------------------------------------------------------------------------
-- 1. Tables
-- ----------------------------------------------------------------------------

create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text unique not null,
  full_name text not null default '',
  role text not null default 'user' check (role in ('admin', 'user')),
  monitoring_enabled boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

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
  user_id uuid not null references public.profiles(id) on delete cascade,
  endpoint text unique not null,
  p256dh text not null,
  auth text not null,
  user_agent text,
  enabled boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.monitoring_settings (
  id integer primary key default 1 check (id = 1),
  default_target_url text not null default 'https://example.com/api/account-status',
  interval_seconds integer not null default 120 check (interval_seconds >= 30),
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

-- Seed singleton settings row
insert into public.monitoring_settings (id)
values (1)
on conflict (id) do nothing;

-- ----------------------------------------------------------------------------
-- 2. Indexes
-- ----------------------------------------------------------------------------

create index if not exists idx_profiles_role on public.profiles(role);
create index if not exists idx_profiles_email on public.profiles(email);

create index if not exists idx_monitored_accounts_user_id on public.monitored_accounts(user_id);
create index if not exists idx_monitored_accounts_status on public.monitored_accounts(status);
create index if not exists idx_monitored_accounts_enabled on public.monitored_accounts(monitoring_enabled);
create index if not exists idx_monitored_accounts_identifier on public.monitored_accounts(account_identifier);

create index if not exists idx_monitoring_logs_account_id_checked_at
  on public.monitoring_logs(account_id, checked_at desc);
create index if not exists idx_monitoring_logs_run_id on public.monitoring_logs(run_id);

create index if not exists idx_notifications_user_id_created_at
  on public.notifications(user_id, created_at desc);
create index if not exists idx_notifications_user_unread
  on public.notifications(user_id, is_read) where is_read = false;
create unique index if not exists idx_notifications_dedupe_key
  on public.notifications(user_id, dedupe_key) where dedupe_key is not null;

create index if not exists idx_push_subscriptions_user_id on public.push_subscriptions(user_id);

-- ----------------------------------------------------------------------------
-- 3. Helper Functions & Triggers
-- ----------------------------------------------------------------------------

create or replace function public.set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists trg_profiles_updated_at on public.profiles;
create trigger trg_profiles_updated_at
  before update on public.profiles
  for each row execute function public.set_updated_at();

drop trigger if exists trg_monitored_accounts_updated_at on public.monitored_accounts;
create trigger trg_monitored_accounts_updated_at
  before update on public.monitored_accounts
  for each row execute function public.set_updated_at();

drop trigger if exists trg_push_subscriptions_updated_at on public.push_subscriptions;
create trigger trg_push_subscriptions_updated_at
  before update on public.push_subscriptions
  for each row execute function public.set_updated_at();

drop trigger if exists trg_monitoring_settings_updated_at on public.monitoring_settings;
create trigger trg_monitoring_settings_updated_at
  before update on public.monitoring_settings
  for each row execute function public.set_updated_at();

-- Automatically create a profile when a user signs up in auth.users
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.profiles (id, email, full_name, role)
  values (
    new.id,
    coalesce(new.email, ''),
    coalesce(new.raw_user_meta_data->>'full_name', split_part(coalesce(new.email, ''), '@', 1)),
    case
      when coalesce(new.raw_user_meta_data->>'role', 'user') = 'admin' then 'admin'
      else 'user'
    end
  )
  on conflict (id) do update
    set email = excluded.email;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- Security-definer role check to prevent RLS recursion
create or replace function public.is_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.profiles
    where id = auth.uid()
      and role = 'admin'
  );
$$;

-- Atomic distributed execution lock for monitoring runs
create or replace function public.acquire_monitoring_lock(
  p_owner text,
  p_ttl_seconds integer default 110
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_acquired boolean := false;
begin
  update public.monitoring_settings
  set
    lock_owner = p_owner,
    lock_expires_at = now() + make_interval(secs => p_ttl_seconds),
    last_run_status = 'RUNNING',
    updated_at = now()
  where id = 1
    and is_paused = false
    and (
      lock_owner is null
      or lock_expires_at is null
      or lock_expires_at < now()
    );

  get diagnostics v_acquired = row_count;
  return v_acquired;
end;
$$;

create or replace function public.release_monitoring_lock(
  p_owner text,
  p_status text,
  p_duration_ms integer,
  p_summary jsonb default '{}'::jsonb
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_interval integer;
begin
  select interval_seconds into v_interval from public.monitoring_settings where id = 1;

  update public.monitoring_settings
  set
    lock_owner = null,
    lock_expires_at = null,
    last_run_at = now(),
    next_run_at = now() + make_interval(secs => coalesce(v_interval, 120)),
    last_run_status = p_status,
    last_run_duration_ms = p_duration_ms,
    last_run_summary = p_summary,
    updated_at = now()
  where id = 1
    and (lock_owner = p_owner or lock_owner is null);
end;
$$;

-- ----------------------------------------------------------------------------
-- 4. Column-level protection & Row Level Security (RLS)
-- ----------------------------------------------------------------------------

-- Never allow anon/authenticated clients to read encrypted_credentials directly
revoke select (encrypted_credentials) on public.monitored_accounts from anon, authenticated;

alter table public.profiles enable row level security;
alter table public.monitored_accounts enable row level security;
alter table public.monitoring_logs enable row level security;
alter table public.notifications enable row level security;
alter table public.push_subscriptions enable row level security;
alter table public.monitoring_settings enable row level security;

-- profiles policies
create policy "Users can view own profile"
  on public.profiles for select
  using (auth.uid() = id or public.is_admin());

create policy "Users can update own non-role profile fields"
  on public.profiles for update
  using (auth.uid() = id)
  with check (
    auth.uid() = id
    and role = (select p.role from public.profiles p where p.id = auth.uid())
  );

create policy "Admins can manage all profiles"
  on public.profiles for all
  using (public.is_admin())
  with check (public.is_admin());

-- monitored_accounts policies
create policy "Users can view own monitored accounts"
  on public.monitored_accounts for select
  using (user_id = auth.uid() or public.is_admin());

create policy "Admins can manage all monitored accounts"
  on public.monitored_accounts for all
  using (public.is_admin())
  with check (public.is_admin());

-- monitoring_logs policies
create policy "Users can view logs for own accounts"
  on public.monitoring_logs for select
  using (
    public.is_admin()
    or exists (
      select 1 from public.monitored_accounts ma
      where ma.id = monitoring_logs.account_id
        and ma.user_id = auth.uid()
    )
  );

create policy "Admins can manage monitoring logs"
  on public.monitoring_logs for all
  using (public.is_admin())
  with check (public.is_admin());

-- notifications policies
create policy "Users can view own notifications"
  on public.notifications for select
  using (user_id = auth.uid() or public.is_admin());

create policy "Users can mark own notifications as read"
  on public.notifications for update
  using (user_id = auth.uid())
  with check (user_id = auth.uid());

create policy "Admins can manage notifications"
  on public.notifications for all
  using (public.is_admin())
  with check (public.is_admin());

-- push_subscriptions policies
create policy "Users can view own push subscriptions"
  on public.push_subscriptions for select
  using (user_id = auth.uid() or public.is_admin());

create policy "Users can insert own push subscriptions"
  on public.push_subscriptions for insert
  with check (user_id = auth.uid());

create policy "Users can update own push subscriptions"
  on public.push_subscriptions for update
  using (user_id = auth.uid())
  with check (user_id = auth.uid());

create policy "Users can delete own push subscriptions"
  on public.push_subscriptions for delete
  using (user_id = auth.uid() or public.is_admin());

-- monitoring_settings policies
create policy "Authenticated users can view monitoring settings"
  on public.monitoring_settings for select
  to authenticated
  using (true);

create policy "Admins can update monitoring settings"
  on public.monitoring_settings for update
  using (public.is_admin())
  with check (public.is_admin());

-- ----------------------------------------------------------------------------
-- 5. Enable Supabase Realtime
-- ----------------------------------------------------------------------------

alter publication supabase_realtime add table public.notifications;
alter publication supabase_realtime add table public.monitored_accounts;
alter publication supabase_realtime add table public.monitoring_settings;
