import { NextResponse } from 'next/server';
import { requireApiAuth } from '@/lib/auth';
import { sendWebPushToUsers } from '@/lib/notifications/push';
import { checkRateLimit } from '@/lib/rate-limit';

export async function POST() {
  const { error, session } = await requireApiAuth();
  if (error || !session) return error;

  const rl = checkRateLimit(`push-test:${session.userId}`, 5, 60_000);
  if (!rl.allowed) {
    return NextResponse.json({ error: 'Rate limit exceeded. Try again in a minute.' }, { status: 429 });
  }

  const result = await sendWebPushToUsers([session.userId], {
    title: 'Test Push Notification',
    body: 'AccountPulse push notifications are active on this device.',
    tag: 'test-push',
    url: session.profile.role === 'admin' ? '/admin' : '/dashboard',
    type: 'SYSTEM',
  });

  return NextResponse.json(result);
}
