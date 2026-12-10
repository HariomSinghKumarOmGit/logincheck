import { redirect } from 'next/navigation';
import { getCurrentUserWithProfile } from '@/lib/auth';
import { dbQuery } from '@/lib/db';
import { AppShell } from '@/components/app-shell';
import { NotificationsCenterClient } from '@/components/notifications-center-client';
import type { NotificationItem } from '@/types/database';

export const instant = false;

export default async function NotificationsPage() {
  const session = await getCurrentUserWithProfile();
  if (!session) redirect('/login');

  const { rows } = await dbQuery<NotificationItem>(
    `select * from public.notifications
     where user_id = $1
     order by created_at desc
     limit 100`,
    [session.userId]
  );

  return (
    <AppShell profile={session.profile}>
      <NotificationsCenterClient
        userId={session.userId}
        initialNotifications={rows}
      />
    </AppShell>
  );
}
