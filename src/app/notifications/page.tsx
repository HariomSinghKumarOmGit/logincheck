import { redirect } from 'next/navigation';
import { getCurrentUserWithProfile } from '@/lib/auth';
import { createClient } from '@/lib/supabase/server';
import { AppShell } from '@/components/app-shell';
import { NotificationsCenterClient } from '@/components/notifications-center-client';
import type { NotificationItem } from '@/types/database';

export const instant = false;

export default async function NotificationsPage() {
  const session = await getCurrentUserWithProfile();
  if (!session) redirect('/login');

  const supabase = await createClient();
  const { data } = await supabase
    .from('notifications')
    .select('*')
    .eq('user_id', session.userId)
    .order('created_at', { ascending: false })
    .limit(100);

  return (
    <AppShell profile={session.profile}>
      <NotificationsCenterClient
        userId={session.userId}
        initialNotifications={(data ?? []) as NotificationItem[]}
      />
    </AppShell>
  );
}
