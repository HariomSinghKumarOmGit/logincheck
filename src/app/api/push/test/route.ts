import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getCurrentUserWithProfile } from '@/lib/auth';
import {
  getPublicVapidInfo,
  sendWebPushToEndpoint,
  sendWebPushToUsers,
} from '@/lib/notifications/push';
import { checkRateLimit } from '@/lib/rate-limit';

const testSchema = z
  .object({
    endpoint: z.string().url().optional(),
    url: z.enum(['/dashboard', '/admin', '/refill-monitor', '/notifications']).optional(),
  })
  .optional();

export async function POST(req: NextRequest) {
  const session = await getCurrentUserWithProfile();
  const forwarded = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  const rateKey = session?.userId ?? forwarded ?? req.headers.get('x-real-ip') ?? 'anonymous';

  const rl = checkRateLimit(`push-test:${rateKey}`, 10, 60_000);
  if (!rl.allowed) {
    return NextResponse.json({ error: 'Rate limit exceeded. Try again in a minute.' }, { status: 429 });
  }

  const vapid = getPublicVapidInfo();
  if (!vapid.configured) {
    return NextResponse.json(
      {
        error:
          'Web Push VAPID keys are not configured on this server (NEXT_PUBLIC_VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY).',
        sent: 0,
        failed: 0,
        pruned: 0,
      },
      { status: 503 }
    );
  }

  const rawBody = await req.json().catch(() => ({}));
  const parsed = testSchema.safeParse(rawBody);
  const endpoint = parsed.success ? parsed.data?.endpoint : undefined;
  const targetUrl =
    (parsed.success ? parsed.data?.url : undefined) ??
    (session?.profile.role === 'admin' ? '/admin' : session ? '/dashboard' : '/refill-monitor');

  if (!endpoint && !session) {
    return NextResponse.json(
      { error: 'Device push subscription endpoint is required. Enable Push first.' },
      { status: 400 }
    );
  }

  const payload = {
    title:
      targetUrl === '/refill-monitor'
        ? 'Test Alert — 1win Refill Monitor'
        : 'Test Push Notification',
    body:
      targetUrl === '/refill-monitor'
        ? 'Background Web Push is active. Alerts will appear natively even if this tab is closed.'
        : 'AccountPulse background notifications are active on this device.',
    tag: `test-push-${Date.now()}`,
    url: targetUrl,
    type: 'TEST',
  };

  const result = endpoint
    ? await sendWebPushToEndpoint(endpoint, payload)
    : await sendWebPushToUsers([session!.userId], payload);

  if (result.sent === 0 && result.failed === 0 && result.errors.length === 0) {
    return NextResponse.json(
      {
        ...result,
        error: 'No active push subscription found on the server for this device. Click Enable Push first.',
      },
      { status: 404 }
    );
  }

  if (result.sent === 0 && result.failed > 0) {
    return NextResponse.json(
      {
        ...result,
        error: result.errors[0] ?? 'Push service rejected delivery. Re-enable push on this device.',
      },
      { status: 502 }
    );
  }

  return NextResponse.json(result);
}
