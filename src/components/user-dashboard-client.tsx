'use client';

import * as React from 'react';
import Link from 'next/link';
import { Activity, Clock, ExternalLink, History, RefreshCw } from 'lucide-react';
import { createClient } from '@/lib/supabase/client';
import { formatDateTime, formatRelativeTime } from '@/lib/utils';
import { StatusBadge } from '@/components/ui/status-badge';
import { PushManager } from '@/components/push-manager';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import type { MonitoredAccount, MonitoringLog, NotificationItem } from '@/types/database';

export function UserDashboardClient({
  userId,
  initialAccounts,
  initialLogs,
  initialNotifications,
}: {
  userId: string;
  initialAccounts: MonitoredAccount[];
  initialLogs: MonitoringLog[];
  initialNotifications: NotificationItem[];
}) {
  const [accounts, setAccounts] = React.useState<MonitoredAccount[]>(initialAccounts);
  const [logs, setLogs] = React.useState<MonitoringLog[]>(initialLogs);
  const [notifications, setNotifications] = React.useState<NotificationItem[]>(initialNotifications);

  React.useEffect(() => {
    const supabase = createClient();

    const accountsChannel = supabase
      .channel(`user-accounts:${userId}`)
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'monitored_accounts',
          filter: `user_id=eq.${userId}`,
        },
        async () => {
          const { data } = await supabase
            .from('monitored_accounts')
            .select(
              'id, user_id, account_identifier, target_url, verification_method, status, monitoring_enabled, last_checked_at, last_verified_at, last_status_change_at, consecutive_failures, last_error, metadata, created_at, updated_at'
            )
            .eq('user_id', userId)
            .order('created_at', { ascending: false });
          if (data) setAccounts(data as MonitoredAccount[]);

          const { data: recentLogs } = await supabase
            .from('monitoring_logs')
            .select('*, monitored_accounts(account_identifier, target_url)')
            .order('checked_at', { ascending: false })
            .limit(20);
          if (recentLogs) setLogs(recentLogs as MonitoringLog[]);
        }
      )
      .subscribe();

    const notifChannel = supabase
      .channel(`user-notifs-preview:${userId}`)
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'notifications',
          filter: `user_id=eq.${userId}`,
        },
        async () => {
          const res = await fetch('/api/notifications');
          if (res.ok) {
            const data = await res.json();
            setNotifications((data.notifications ?? []).slice(0, 5));
          }
        }
      )
      .subscribe();

    return () => {
      supabase.removeChannel(accountsChannel);
      supabase.removeChannel(notifChannel);
    };
  }, [userId]);

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-2xl font-bold tracking-tight">My Account Status</h2>
        <p className="text-sm text-muted-foreground">
          Live automated monitoring every 2 minutes. Updates appear automatically.
        </p>
      </div>

      {/* Assigned Accounts */}
      {accounts.length === 0 ? (
        <Card>
          <CardContent className="py-10 text-center text-sm text-muted-foreground">
            No monitored account has been assigned to your profile yet. Please contact an
            administrator.
          </CardContent>
        </Card>
      ) : (
        <div className="grid gap-4 md:grid-cols-2">
          {accounts.map((account) => (
            <Card key={account.id} className="overflow-hidden">
              <CardHeader className="flex flex-row items-start justify-between gap-4 space-y-0">
                <div>
                  <CardTitle className="text-lg font-bold">
                    {account.account_identifier}
                  </CardTitle>
                  <CardDescription className="mt-1 flex items-center gap-1.5 break-all">
                    <ExternalLink className="h-3.5 w-3.5 shrink-0" />
                    {account.target_url}
                  </CardDescription>
                </div>
                <StatusBadge status={account.status} size="lg" />
              </CardHeader>
              <CardContent className="space-y-3 pt-2">
                <div className="grid grid-cols-2 gap-3 rounded-lg bg-muted/50 p-3 text-xs">
                  <div>
                    <span className="text-muted-foreground block">Last Checked</span>
                    <span className="font-medium flex items-center gap-1 mt-0.5">
                      <Clock className="h-3 w-3" />
                      {formatRelativeTime(account.last_checked_at)}
                    </span>
                  </div>
                  <div>
                    <span className="text-muted-foreground block">Last Verified</span>
                    <span className="font-medium flex items-center gap-1 mt-0.5">
                      <RefreshCw className="h-3 w-3" />
                      {formatRelativeTime(account.last_verified_at)}
                    </span>
                  </div>
                  <div>
                    <span className="text-muted-foreground block">Monitoring</span>
                    <span className="font-medium mt-0.5 block">
                      {account.monitoring_enabled ? 'Enabled' : 'Paused'}
                    </span>
                  </div>
                  <div>
                    <span className="text-muted-foreground block">Last Status Change</span>
                    <span className="font-medium mt-0.5 block">
                      {formatRelativeTime(account.last_status_change_at)}
                    </span>
                  </div>
                </div>

                {account.last_error && account.status === 'UNKNOWN' && (
                  <p className="text-xs text-amber-600 dark:text-amber-400">
                    Latest note: {account.last_error}
                  </p>
                )}
              </CardContent>
            </Card>
          ))}
        </div>
      )}

      {/* Web Push Controls */}
      <PushManager />

      {/* History & Recent Notifications */}
      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <History className="h-4 w-4 text-blue-500" />
              Monitoring Activity Timeline
            </CardTitle>
            <CardDescription>Recent automated status checks for your account(s)</CardDescription>
          </CardHeader>
          <CardContent>
            {logs.length === 0 ? (
              <p className="py-6 text-center text-sm text-muted-foreground">
                No checks recorded yet.
              </p>
            ) : (
              <div className="space-y-3 max-h-80 overflow-y-auto pr-1">
                {logs.map((log) => (
                  <div
                    key={log.id}
                    className="flex items-start justify-between gap-3 rounded-lg border border-border p-3 text-xs"
                  >
                    <div className="space-y-1">
                      <div className="flex items-center gap-2">
                        <StatusBadge status={log.status} />
                        {log.status_changed && (
                          <span className="rounded bg-blue-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-blue-600 dark:text-blue-400">
                            CHANGED
                          </span>
                        )}
                      </div>
                      <p className="text-muted-foreground">{log.message || 'Check completed'}</p>
                    </div>
                    <div className="text-right text-[11px] text-muted-foreground shrink-0">
                      <div>{formatDateTime(log.checked_at)}</div>
                      {log.response_time_ms !== null && <div>{log.response_time_ms}ms</div>}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0">
            <div>
              <CardTitle className="flex items-center gap-2">
                <Activity className="h-4 w-4 text-emerald-500" />
                Recent Alerts
              </CardTitle>
              <CardDescription>Latest status change notifications</CardDescription>
            </div>
            <Link href="/notifications" className="text-xs font-medium hover:underline">
              View all
            </Link>
          </CardHeader>
          <CardContent>
            {notifications.length === 0 ? (
              <p className="py-6 text-center text-sm text-muted-foreground">
                No notifications received yet.
              </p>
            ) : (
              <div className="space-y-3">
                {notifications.map((n) => (
                  <div
                    key={n.id}
                    className="rounded-lg border border-border p-3 text-xs space-y-1"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold">{n.title}</span>
                      <span className="text-[11px] text-muted-foreground">
                        {formatRelativeTime(n.created_at)}
                      </span>
                    </div>
                    <p className="text-muted-foreground">{n.message}</p>
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
