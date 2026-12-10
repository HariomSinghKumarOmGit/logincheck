'use client';

import * as React from 'react';
import {
  Activity,
  AlertOctagon,
  CheckCircle2,
  Clock,
  Edit2,
  HelpCircle,
  KeyRound,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Shield,
  Trash2,
  UserPlus,
  Users,
} from 'lucide-react';
import { createClient } from '@/lib/supabase/client';
import { formatDateTime, formatRelativeTime } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { StatusBadge } from '@/components/ui/status-badge';
import { PushManager } from '@/components/push-manager';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import type {
  MonitoredAccount,
  MonitoringLog,
  MonitoringSettings,
  Profile,
  VerificationMethod,
} from '@/types/database';

interface AdminUserRow extends Profile {
  accounts: MonitoredAccount[];
}

type AdminTab = 'overview' | 'users' | 'accounts' | 'logs' | 'settings';

export function AdminDashboardClient({
  initialUsers,
  initialAccounts,
  initialLogs,
  initialSettings,
}: {
  initialUsers: AdminUserRow[];
  initialAccounts: MonitoredAccount[];
  initialLogs: MonitoringLog[];
  initialSettings: MonitoringSettings;
}) {
  const [tab, setTab] = React.useState<AdminTab>('overview');
  const [users, setUsers] = React.useState<AdminUserRow[]>(initialUsers);
  const [accounts, setAccounts] = React.useState<MonitoredAccount[]>(initialAccounts);
  const [logs, setLogs] = React.useState<MonitoringLog[]>(initialLogs);
  const [settings, setSettings] = React.useState<MonitoringSettings>(initialSettings);

  const [search, setSearch] = React.useState('');
  const [runningCheck, setRunningCheck] = React.useState(false);
  const [banner, setBanner] = React.useState<string | null>(null);

  // Add User modal state
  const [showAddUser, setShowAddUser] = React.useState(false);
  const [newUser, setNewUser] = React.useState({
    full_name: '',
    email: '',
    password: '',
    role: 'user' as 'user' | 'admin',
    account_identifier: '',
    target_url: initialSettings.default_target_url,
    verification_method: 'json_api' as VerificationMethod,
    account_username: '',
    account_password: '',
  });

  // Edit User modal state
  const [editingUser, setEditingUser] = React.useState<AdminUserRow | null>(null);
  const [editUserForm, setEditUserForm] = React.useState({
    full_name: '',
    email: '',
    role: 'user' as 'user' | 'admin',
    password: '',
  });

  // Add / Edit Account modal state
  const [showAccountModal, setShowAccountModal] = React.useState(false);
  const [editingAccount, setEditingAccount] = React.useState<MonitoredAccount | null>(null);
  const [accountForm, setAccountForm] = React.useState({
    user_id: '',
    account_identifier: '',
    target_url: initialSettings.default_target_url,
    verification_method: 'json_api' as VerificationMethod,
    username: '',
    password: '',
    apiKey: '',
    bearerToken: '',
  });

  const refreshAll = React.useCallback(async () => {
    const [uRes, aRes, lRes, sRes] = await Promise.all([
      fetch('/api/admin/users'),
      fetch('/api/admin/accounts'),
      fetch('/api/admin/logs?limit=50'),
      fetch('/api/admin/settings'),
    ]);
    if (uRes.ok) {
      const d = await uRes.json();
      setUsers(d.users ?? []);
    }
    if (aRes.ok) {
      const d = await aRes.json();
      setAccounts(d.accounts ?? []);
    }
    if (lRes.ok) {
      const d = await lRes.json();
      setLogs(d.logs ?? []);
    }
    if (sRes.ok) {
      const d = await sRes.json();
      if (d.settings) setSettings(d.settings);
    }
  }, []);

  React.useEffect(() => {
    const supabase = createClient();
    const channel = supabase
      .channel('admin-realtime')
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'monitored_accounts' },
        () => refreshAll()
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'monitoring_settings' },
        () => refreshAll()
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, [refreshAll]);

  // Metrics
  const totalUsers = users.length;
  const totalAccounts = accounts.length;
  const activeCount = accounts.filter((a) => a.status === 'ACTIVE').length;
  const blockedCount = accounts.filter((a) => a.status === 'BLOCKED').length;
  const awaitingCount = accounts.filter(
    (a) => a.status === 'UNKNOWN' || a.status === 'CHECKING'
  ).length;

  const filteredUsers = users.filter((u) => {
    if (!search.trim()) return true;
    const q = search.toLowerCase();
    return (
      u.full_name.toLowerCase().includes(q) ||
      u.email.toLowerCase().includes(q) ||
      u.accounts.some((a) => a.account_identifier.toLowerCase().includes(q))
    );
  });

  const handleRunNow = async () => {
    setRunningCheck(true);
    setBanner(null);
    try {
      const res = await fetch('/api/cron/monitor', { method: 'POST' });
      const data = await res.json();
      if (res.ok) {
        setBanner(
          `Monitoring cycle completed in ${data.durationMs}ms: ${data.active} active, ${data.blocked} blocked, ${data.unknown} unknown (${data.notificationsSent} notification(s) sent).`
        );
      } else {
        setBanner(data.reason ?? data.error ?? 'Could not acquire monitoring lock.');
      }
      await refreshAll();
    } finally {
      setRunningCheck(false);
    }
  };

  const handleTogglePause = async () => {
    const res = await fetch('/api/admin/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ is_paused: !settings.is_paused }),
    });
    if (res.ok) {
      const data = await res.json();
      setSettings(data.settings);
    }
  };

  const handleCreateUser = async (e: React.FormEvent) => {
    e.preventDefault();
    setBanner(null);
    const res = await fetch('/api/admin/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...newUser,
        target_url: newUser.account_identifier ? newUser.target_url : undefined,
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      setBanner(`Error: ${data.error}`);
      return;
    }
    setShowAddUser(false);
    setNewUser({
      full_name: '',
      email: '',
      password: '',
      role: 'user',
      account_identifier: '',
      target_url: settings.default_target_url,
      verification_method: 'json_api',
      account_username: '',
      account_password: '',
    });
    setBanner('User created successfully.');
    await refreshAll();
  };

  const handleUpdateUser = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingUser) return;
    const payload: Record<string, unknown> = {
      full_name: editUserForm.full_name,
      email: editUserForm.email,
      role: editUserForm.role,
    };
    if (editUserForm.password) payload.password = editUserForm.password;

    const res = await fetch(`/api/admin/users/${editingUser.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok) {
      setBanner(`Error: ${data.error}`);
      return;
    }
    setEditingUser(null);
    setBanner('User updated.');
    await refreshAll();
  };

  const handleToggleUserMonitoring = async (user: AdminUserRow) => {
    await fetch(`/api/admin/users/${user.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ monitoring_enabled: !user.monitoring_enabled }),
    });
    await refreshAll();
  };

  const handleDeleteUser = async (userId: string) => {
    if (!confirm('Remove this user and all their monitored accounts?')) return;
    const res = await fetch(`/api/admin/users/${userId}`, { method: 'DELETE' });
    const data = await res.json();
    if (!res.ok) {
      setBanner(`Error: ${data.error}`);
      return;
    }
    await refreshAll();
  };

  const openNewAccountModal = () => {
    setEditingAccount(null);
    setAccountForm({
      user_id: users[0]?.id ?? '',
      account_identifier: '',
      target_url: settings.default_target_url,
      verification_method: 'json_api',
      username: '',
      password: '',
      apiKey: '',
      bearerToken: '',
    });
    setShowAccountModal(true);
  };

  const openEditAccountModal = (acc: MonitoredAccount) => {
    setEditingAccount(acc);
    setAccountForm({
      user_id: acc.user_id,
      account_identifier: acc.account_identifier,
      target_url: acc.target_url,
      verification_method: acc.verification_method,
      username: '',
      password: '',
      apiKey: '',
      bearerToken: '',
    });
    setShowAccountModal(true);
  };

  const handleSaveAccount = async (e: React.FormEvent) => {
    e.preventDefault();
    const url = editingAccount
      ? `/api/admin/accounts/${editingAccount.id}`
      : '/api/admin/accounts';
    const method = editingAccount ? 'PATCH' : 'POST';

    const res = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(accountForm),
    });
    const data = await res.json();
    if (!res.ok) {
      setBanner(`Error: ${data.error}`);
      return;
    }
    setShowAccountModal(false);
    setBanner(editingAccount ? 'Account updated.' : 'Monitored account added.');
    await refreshAll();
  };

  const handleToggleAccountMonitoring = async (acc: MonitoredAccount) => {
    await fetch(`/api/admin/accounts/${acc.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ monitoring_enabled: !acc.monitoring_enabled }),
    });
    await refreshAll();
  };

  const handleDeleteAccount = async (id: string) => {
    if (!confirm('Delete this monitored account?')) return;
    await fetch(`/api/admin/accounts/${id}`, { method: 'DELETE' });
    await refreshAll();
  };

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    const res = await fetch('/api/admin/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        default_target_url: settings.default_target_url,
        interval_seconds: Number(settings.interval_seconds),
        request_timeout_ms: Number(settings.request_timeout_ms),
        max_retries: Number(settings.max_retries),
        concurrency_limit: Number(settings.concurrency_limit),
        is_paused: settings.is_paused,
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      setBanner(`Error: ${data.error}`);
      return;
    }
    setSettings(data.settings);
    setBanner('Monitoring settings saved.');
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-2xl font-bold tracking-tight">Admin Console</h2>
          <p className="text-sm text-muted-foreground">
            Manage users, encrypted account credentials, and the 2-minute cloud monitoring engine.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" onClick={handleTogglePause}>
            {settings.is_paused ? (
              <>
                <Play className="h-4 w-4 text-emerald-500" />
                Resume Engine
              </>
            ) : (
              <>
                <Pause className="h-4 w-4 text-amber-500" />
                Pause Engine
              </>
            )}
          </Button>
          <Button size="sm" onClick={handleRunNow} disabled={runningCheck}>
            <RefreshCw className={`h-4 w-4 ${runningCheck ? 'animate-spin' : ''}`} />
            {runningCheck ? 'Running Check...' : 'Run Check Now'}
          </Button>
        </div>
      </div>

      {banner && (
        <div className="rounded-lg border border-border bg-card px-4 py-3 text-sm flex items-center justify-between">
          <span>{banner}</span>
          <button
            onClick={() => setBanner(null)}
            className="text-xs text-muted-foreground hover:text-foreground cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Navigation Tabs */}
      <div className="flex flex-wrap gap-2 border-b border-border pb-3">
        {(
          [
            { id: 'overview', label: 'Overview', icon: Activity },
            { id: 'users', label: `Users (${totalUsers})`, icon: Users },
            { id: 'accounts', label: `Accounts (${totalAccounts})`, icon: Shield },
            { id: 'logs', label: 'Activity Logs', icon: Clock },
            { id: 'settings', label: 'Settings & Push', icon: Settings },
          ] as const
        ).map((item) => {
          const Icon = item.icon;
          return (
            <Button
              key={item.id}
              size="sm"
              variant={tab === item.id ? 'default' : 'ghost'}
              onClick={() => setTab(item.id)}
            >
              <Icon className="h-4 w-4" />
              {item.label}
            </Button>
          );
        })}
      </div>

      {/* OVERVIEW TAB */}
      {tab === 'overview' && (
        <div className="space-y-6">
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <Card>
              <CardHeader className="pb-2">
                <CardDescription>Total Registered Users</CardDescription>
                <CardTitle className="text-3xl font-bold">{totalUsers}</CardTitle>
              </CardHeader>
              <CardContent className="text-xs text-muted-foreground">
                {totalAccounts} monitored account(s) assigned
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="pb-2">
                <CardDescription className="flex items-center gap-1.5">
                  <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500" />
                  Active Accounts
                </CardDescription>
                <CardTitle className="text-3xl font-bold text-emerald-600 dark:text-emerald-400">
                  {activeCount}
                </CardTitle>
              </CardHeader>
              <CardContent className="text-xs text-muted-foreground">
                Verified operational
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="pb-2">
                <CardDescription className="flex items-center gap-1.5">
                  <AlertOctagon className="h-3.5 w-3.5 text-red-500" />
                  Blocked Accounts
                </CardDescription>
                <CardTitle className="text-3xl font-bold text-red-600 dark:text-red-400">
                  {blockedCount}
                </CardTitle>
              </CardHeader>
              <CardContent className="text-xs text-muted-foreground">
                No automated action taken
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="pb-2">
                <CardDescription className="flex items-center gap-1.5">
                  <HelpCircle className="h-3.5 w-3.5 text-slate-400" />
                  Awaiting Verification
                </CardDescription>
                <CardTitle className="text-3xl font-bold">{awaitingCount}</CardTitle>
              </CardHeader>
              <CardContent className="text-xs text-muted-foreground">
                Retried on next scheduled run
              </CardContent>
            </Card>
          </div>

          <div className="grid gap-4 md:grid-cols-3">
            <Card>
              <CardHeader className="pb-2">
                <CardDescription>Monitoring System Health</CardDescription>
                <CardTitle className="text-lg">
                  {settings.is_paused ? 'PAUSED' : settings.last_run_status}
                </CardTitle>
              </CardHeader>
              <CardContent className="text-xs text-muted-foreground">
                Interval: every {settings.interval_seconds}s · Concurrency:{' '}
                {settings.concurrency_limit}
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="pb-2">
                <CardDescription>Last Monitoring Execution</CardDescription>
                <CardTitle className="text-lg">
                  {formatRelativeTime(settings.last_run_at)}
                </CardTitle>
              </CardHeader>
              <CardContent className="text-xs text-muted-foreground">
                {formatDateTime(settings.last_run_at)}
                {settings.last_run_duration_ms !== null
                  ? ` (${settings.last_run_duration_ms}ms)`
                  : ''}
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="pb-2">
                <CardDescription>Next Scheduled Execution</CardDescription>
                <CardTitle className="text-lg">
                  {settings.is_paused ? 'Paused' : formatRelativeTime(settings.next_run_at)}
                </CardTitle>
              </CardHeader>
              <CardContent className="text-xs text-muted-foreground">
                {settings.is_paused ? 'Resume engine to schedule' : formatDateTime(settings.next_run_at)}
              </CardContent>
            </Card>
          </div>

          <PushManager />
        </div>
      )}

      {/* USERS TAB */}
      {tab === 'users' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="relative w-full sm:w-80">
              <Search className="absolute left-3 top-2.5 h-4 w-4 text-muted-foreground" />
              <Input
                placeholder="Search by name, email, or account ID..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="pl-9"
              />
            </div>
            <Button size="sm" onClick={() => setShowAddUser(true)}>
              <UserPlus className="h-4 w-4" />
              Add User
            </Button>
          </div>

          <Card>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="border-b border-border bg-muted/40 text-xs uppercase text-muted-foreground">
                  <tr>
                    <th className="px-4 py-3">User</th>
                    <th className="px-4 py-3">Role</th>
                    <th className="px-4 py-3">Assigned Account(s)</th>
                    <th className="px-4 py-3">Status</th>
                    <th className="px-4 py-3">Last Checked</th>
                    <th className="px-4 py-3">Monitoring</th>
                    <th className="px-4 py-3 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {filteredUsers.map((u) => {
                    const primaryAcc = u.accounts[0];
                    return (
                      <tr key={u.id} className="hover:bg-muted/30">
                        <td className="px-4 py-3">
                          <div className="font-medium">{u.full_name || '—'}</div>
                          <div className="text-xs text-muted-foreground">{u.email}</div>
                        </td>
                        <td className="px-4 py-3">
                          <span className="rounded bg-muted px-2 py-0.5 text-xs font-medium uppercase">
                            {u.role}
                          </span>
                        </td>
                        <td className="px-4 py-3 text-xs">
                          {u.accounts.length === 0 ? (
                            <span className="text-muted-foreground">Unassigned</span>
                          ) : (
                            u.accounts.map((a) => (
                              <div key={a.id} className="font-mono">
                                {a.account_identifier}
                              </div>
                            ))
                          )}
                        </td>
                        <td className="px-4 py-3">
                          {primaryAcc ? (
                            <StatusBadge status={primaryAcc.status} />
                          ) : (
                            <span className="text-xs text-muted-foreground">—</span>
                          )}
                        </td>
                        <td className="px-4 py-3 text-xs text-muted-foreground">
                          {primaryAcc ? formatRelativeTime(primaryAcc.last_checked_at) : '—'}
                        </td>
                        <td className="px-4 py-3">
                          <Button
                            size="sm"
                            variant={u.monitoring_enabled ? 'outline' : 'secondary'}
                            onClick={() => handleToggleUserMonitoring(u)}
                          >
                            {u.monitoring_enabled ? 'Enabled' : 'Disabled'}
                          </Button>
                        </td>
                        <td className="px-4 py-3 text-right">
                          <div className="inline-flex items-center gap-1">
                            <Button
                              size="icon"
                              variant="ghost"
                              onClick={() => {
                                setEditingUser(u);
                                setEditUserForm({
                                  full_name: u.full_name,
                                  email: u.email,
                                  role: u.role,
                                  password: '',
                                });
                              }}
                            >
                              <Edit2 className="h-4 w-4" />
                            </Button>
                            <Button
                              size="icon"
                              variant="ghost"
                              onClick={() => handleDeleteUser(u.id)}
                            >
                              <Trash2 className="h-4 w-4 text-red-500" />
                            </Button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                  {filteredUsers.length === 0 && (
                    <tr>
                      <td colSpan={7} className="px-4 py-8 text-center text-muted-foreground">
                        No matching users found.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </Card>
        </div>
      )}

      {/* ACCOUNTS TAB */}
      {tab === 'accounts' && (
        <div className="space-y-4">
          <div className="flex justify-end">
            <Button size="sm" onClick={openNewAccountModal}>
              <Plus className="h-4 w-4" />
              Add Monitored Account
            </Button>
          </div>

          <Card>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="border-b border-border bg-muted/40 text-xs uppercase text-muted-foreground">
                  <tr>
                    <th className="px-4 py-3">Account ID</th>
                    <th className="px-4 py-3">Assigned User</th>
                    <th className="px-4 py-3">Target URL</th>
                    <th className="px-4 py-3">Credentials</th>
                    <th className="px-4 py-3">Status</th>
                    <th className="px-4 py-3">Last Checked</th>
                    <th className="px-4 py-3">Last Verified</th>
                    <th className="px-4 py-3">Enabled</th>
                    <th className="px-4 py-3 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {accounts.map((acc) => (
                    <tr key={acc.id} className="hover:bg-muted/30">
                      <td className="px-4 py-3 font-mono text-xs font-semibold">
                        {acc.account_identifier}
                      </td>
                      <td className="px-4 py-3 text-xs">
                        <div>{acc.profiles?.full_name || '—'}</div>
                        <div className="text-muted-foreground">{acc.profiles?.email}</div>
                      </td>
                      <td className="px-4 py-3 text-xs max-w-xs truncate text-muted-foreground">
                        {acc.target_url}
                      </td>
                      <td className="px-4 py-3 text-xs">
                        {acc.has_credentials ? (
                          <span className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400">
                            <KeyRound className="h-3.5 w-3.5" />
                            Encrypted
                          </span>
                        ) : (
                          <span className="text-muted-foreground">None</span>
                        )}
                      </td>
                      <td className="px-4 py-3">
                        <StatusBadge status={acc.status} />
                      </td>
                      <td className="px-4 py-3 text-xs text-muted-foreground">
                        {formatRelativeTime(acc.last_checked_at)}
                      </td>
                      <td className="px-4 py-3 text-xs text-muted-foreground">
                        {formatRelativeTime(acc.last_verified_at)}
                      </td>
                      <td className="px-4 py-3">
                        <Button
                          size="sm"
                          variant={acc.monitoring_enabled ? 'outline' : 'secondary'}
                          onClick={() => handleToggleAccountMonitoring(acc)}
                        >
                          {acc.monitoring_enabled ? 'On' : 'Off'}
                        </Button>
                      </td>
                      <td className="px-4 py-3 text-right">
                        <div className="inline-flex items-center gap-1">
                          <Button
                            size="icon"
                            variant="ghost"
                            onClick={() => openEditAccountModal(acc)}
                          >
                            <Edit2 className="h-4 w-4" />
                          </Button>
                          <Button
                            size="icon"
                            variant="ghost"
                            onClick={() => handleDeleteAccount(acc.id)}
                          >
                            <Trash2 className="h-4 w-4 text-red-500" />
                          </Button>
                        </div>
                      </td>
                    </tr>
                  ))}
                  {accounts.length === 0 && (
                    <tr>
                      <td colSpan={9} className="px-4 py-8 text-center text-muted-foreground">
                        No monitored accounts configured yet.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </Card>
        </div>
      )}

      {/* LOGS TAB */}
      {tab === 'logs' && (
        <Card>
          <CardHeader>
            <CardTitle>Monitoring Activity Timeline</CardTitle>
            <CardDescription>Latest 50 automated checks across all accounts</CardDescription>
          </CardHeader>
          <CardContent>
            <div className="space-y-2.5">
              {logs.map((log) => (
                <div
                  key={log.id}
                  className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border p-3 text-xs"
                >
                  <div className="space-y-1">
                    <div className="flex items-center gap-2">
                      <span className="font-mono font-semibold">
                        {log.monitored_accounts?.account_identifier ?? log.account_id}
                      </span>
                      <StatusBadge status={log.status} />
                      {log.status_changed && (
                        <span className="rounded bg-blue-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-blue-600 dark:text-blue-400">
                          {log.previous_status} → {log.status}
                        </span>
                      )}
                    </div>
                    <p className="text-muted-foreground">{log.message}</p>
                  </div>
                  <div className="text-right text-muted-foreground">
                    <div>{formatDateTime(log.checked_at)}</div>
                    {log.response_time_ms !== null && <div>{log.response_time_ms}ms</div>}
                  </div>
                </div>
              ))}
              {logs.length === 0 && (
                <p className="py-8 text-center text-sm text-muted-foreground">
                  No monitoring logs recorded yet.
                </p>
              )}
            </div>
          </CardContent>
        </Card>
      )}

      {/* SETTINGS TAB */}
      {tab === 'settings' && (
        <div className="space-y-6">
          <Card>
            <CardHeader>
              <CardTitle>Monitoring Engine Configuration</CardTitle>
              <CardDescription>
                Control target URL defaults, timeouts, retries, and concurrency limits.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <form onSubmit={handleSaveSettings} className="grid gap-4 sm:grid-cols-2">
                <div className="sm:col-span-2 space-y-1.5">
                  <label className="text-xs font-medium">Default Target URL</label>
                  <Input
                    value={settings.default_target_url}
                    onChange={(e) =>
                      setSettings({ ...settings, default_target_url: e.target.value })
                    }
                    required
                  />
                </div>
                <div className="space-y-1.5">
                  <label className="text-xs font-medium">Interval (seconds)</label>
                  <Input
                    type="number"
                    min={30}
                    value={settings.interval_seconds}
                    onChange={(e) =>
                      setSettings({ ...settings, interval_seconds: Number(e.target.value) })
                    }
                  />
                </div>
                <div className="space-y-1.5">
                  <label className="text-xs font-medium">Request Timeout (ms)</label>
                  <Input
                    type="number"
                    min={1000}
                    value={settings.request_timeout_ms}
                    onChange={(e) =>
                      setSettings({ ...settings, request_timeout_ms: Number(e.target.value) })
                    }
                  />
                </div>
                <div className="space-y-1.5">
                  <label className="text-xs font-medium">Max Retries (transient failures)</label>
                  <Input
                    type="number"
                    min={0}
                    max={5}
                    value={settings.max_retries}
                    onChange={(e) =>
                      setSettings({ ...settings, max_retries: Number(e.target.value) })
                    }
                  />
                </div>
                <div className="space-y-1.5">
                  <label className="text-xs font-medium">Concurrency Limit</label>
                  <Input
                    type="number"
                    min={1}
                    max={20}
                    value={settings.concurrency_limit}
                    onChange={(e) =>
                      setSettings({ ...settings, concurrency_limit: Number(e.target.value) })
                    }
                  />
                </div>
                <div className="sm:col-span-2 flex justify-end pt-2">
                  <Button type="submit">Save Settings</Button>
                </div>
              </form>
            </CardContent>
          </Card>

          <PushManager />
        </div>
      )}

      {/* ADD USER MODAL */}
      {showAddUser && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <Card className="w-full max-w-lg max-h-[90vh] overflow-y-auto">
            <CardHeader>
              <CardTitle>Add New User</CardTitle>
              <CardDescription>
                Create a dashboard user and optionally assign a monitored account.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <form onSubmit={handleCreateUser} className="space-y-3">
                <Input
                  placeholder="Full Name"
                  required
                  value={newUser.full_name}
                  onChange={(e) => setNewUser({ ...newUser, full_name: e.target.value })}
                />
                <Input
                  type="email"
                  placeholder="Email Address"
                  required
                  value={newUser.email}
                  onChange={(e) => setNewUser({ ...newUser, email: e.target.value })}
                />
                <Input
                  type="password"
                  placeholder="Dashboard Login Password (min 8 chars)"
                  required
                  minLength={8}
                  value={newUser.password}
                  onChange={(e) => setNewUser({ ...newUser, password: e.target.value })}
                />
                <select
                  className="flex h-9 w-full rounded-lg border border-border bg-card px-3 text-sm"
                  value={newUser.role}
                  onChange={(e) =>
                    setNewUser({ ...newUser, role: e.target.value as 'user' | 'admin' })
                  }
                >
                  <option value="user">User</option>
                  <option value="admin">Admin</option>
                </select>

                <div className="border-t border-border pt-3 space-y-3">
                  <p className="text-xs font-semibold text-muted-foreground">
                    Optional Initial Account Assignment
                  </p>
                  <Input
                    placeholder="Account ID (e.g. acct_1024)"
                    value={newUser.account_identifier}
                    onChange={(e) =>
                      setNewUser({ ...newUser, account_identifier: e.target.value })
                    }
                  />
                  <Input
                    placeholder="Target Status URL"
                    value={newUser.target_url}
                    onChange={(e) => setNewUser({ ...newUser, target_url: e.target.value })}
                  />
                  <div className="grid grid-cols-2 gap-2">
                    <Input
                      placeholder="Account Username (optional)"
                      value={newUser.account_username}
                      onChange={(e) =>
                        setNewUser({ ...newUser, account_username: e.target.value })
                      }
                    />
                    <Input
                      type="password"
                      placeholder="Account Password (encrypted)"
                      value={newUser.account_password}
                      onChange={(e) =>
                        setNewUser({ ...newUser, account_password: e.target.value })
                      }
                    />
                  </div>
                </div>

                <div className="flex justify-end gap-2 pt-3">
                  <Button type="button" variant="outline" onClick={() => setShowAddUser(false)}>
                    Cancel
                  </Button>
                  <Button type="submit">Create User</Button>
                </div>
              </form>
            </CardContent>
          </Card>
        </div>
      )}

      {/* EDIT USER MODAL */}
      {editingUser && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <Card className="w-full max-w-md">
            <CardHeader>
              <CardTitle>Edit User</CardTitle>
            </CardHeader>
            <CardContent>
              <form onSubmit={handleUpdateUser} className="space-y-3">
                <Input
                  placeholder="Full Name"
                  required
                  value={editUserForm.full_name}
                  onChange={(e) =>
                    setEditUserForm({ ...editUserForm, full_name: e.target.value })
                  }
                />
                <Input
                  type="email"
                  placeholder="Email"
                  required
                  value={editUserForm.email}
                  onChange={(e) => setEditUserForm({ ...editUserForm, email: e.target.value })}
                />
                <select
                  className="flex h-9 w-full rounded-lg border border-border bg-card px-3 text-sm"
                  value={editUserForm.role}
                  onChange={(e) =>
                    setEditUserForm({
                      ...editUserForm,
                      role: e.target.value as 'user' | 'admin',
                    })
                  }
                >
                  <option value="user">User</option>
                  <option value="admin">Admin</option>
                </select>
                <Input
                  type="password"
                  placeholder="New Login Password (leave blank to keep)"
                  value={editUserForm.password}
                  onChange={(e) =>
                    setEditUserForm({ ...editUserForm, password: e.target.value })
                  }
                />
                <div className="flex justify-end gap-2 pt-2">
                  <Button type="button" variant="outline" onClick={() => setEditingUser(null)}>
                    Cancel
                  </Button>
                  <Button type="submit">Save Changes</Button>
                </div>
              </form>
            </CardContent>
          </Card>
        </div>
      )}

      {/* ADD/EDIT ACCOUNT MODAL */}
      {showAccountModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <Card className="w-full max-w-lg">
            <CardHeader>
              <CardTitle>
                {editingAccount ? 'Edit Monitored Account' : 'Add Monitored Account'}
              </CardTitle>
              <CardDescription>
                Credentials are encrypted at rest with AES-256-GCM and never exposed to clients.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <form onSubmit={handleSaveAccount} className="space-y-3">
                <select
                  className="flex h-9 w-full rounded-lg border border-border bg-card px-3 text-sm"
                  value={accountForm.user_id}
                  onChange={(e) => setAccountForm({ ...accountForm, user_id: e.target.value })}
                  required
                >
                  <option value="" disabled>
                    Select Assigned User
                  </option>
                  {users.map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.full_name || u.email} ({u.email})
                    </option>
                  ))}
                </select>

                <Input
                  placeholder="Account ID (e.g. acct_1024)"
                  required
                  value={accountForm.account_identifier}
                  onChange={(e) =>
                    setAccountForm({ ...accountForm, account_identifier: e.target.value })
                  }
                />

                <Input
                  type="url"
                  placeholder="Target Verification URL"
                  required
                  value={accountForm.target_url}
                  onChange={(e) => setAccountForm({ ...accountForm, target_url: e.target.value })}
                />

                <select
                  className="flex h-9 w-full rounded-lg border border-border bg-card px-3 text-sm"
                  value={accountForm.verification_method}
                  onChange={(e) =>
                    setAccountForm({
                      ...accountForm,
                      verification_method: e.target.value as VerificationMethod,
                    })
                  }
                >
                  <option value="json_api">Authorized JSON Status API</option>
                  <option value="http_status">HTTP Status Check</option>
                  <option value="custom_webhook">Custom Webhook POST</option>
                </select>

                <div className="border-t border-border pt-3 space-y-2">
                  <p className="text-xs font-medium text-muted-foreground">
                    {editingAccount
                      ? 'Update Encrypted Credentials (leave blank to keep existing)'
                      : 'Optional Encrypted Credentials'}
                  </p>
                  <div className="grid grid-cols-2 gap-2">
                    <Input
                      placeholder="Username"
                      value={accountForm.username}
                      onChange={(e) =>
                        setAccountForm({ ...accountForm, username: e.target.value })
                      }
                    />
                    <Input
                      type="password"
                      placeholder="Password"
                      value={accountForm.password}
                      onChange={(e) =>
                        setAccountForm({ ...accountForm, password: e.target.value })
                      }
                    />
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <Input
                      type="password"
                      placeholder="API Key (optional)"
                      value={accountForm.apiKey}
                      onChange={(e) => setAccountForm({ ...accountForm, apiKey: e.target.value })}
                    />
                    <Input
                      type="password"
                      placeholder="Bearer Token (optional)"
                      value={accountForm.bearerToken}
                      onChange={(e) =>
                        setAccountForm({ ...accountForm, bearerToken: e.target.value })
                      }
                    />
                  </div>
                </div>

                <div className="flex justify-end gap-2 pt-3">
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => setShowAccountModal(false)}
                  >
                    Cancel
                  </Button>
                  <Button type="submit">Save Account</Button>
                </div>
              </form>
            </CardContent>
          </Card>
        </div>
      )}
    </div>
  );
}
