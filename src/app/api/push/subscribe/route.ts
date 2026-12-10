import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getCurrentUserWithProfile } from '@/lib/auth';
import {
  deletePushSubscription,
  getPublicVapidInfo,
  getPushSubscriptionSummary,
  setPushSubscriptionEnabled,
  upsertPushSubscription,
} from '@/lib/notifications/push';
import { checkRateLimit } from '@/lib/rate-limit';

const subscribeSchema = z.object({
  endpoint: z.string().url(),
  keys: z.object({
    p256dh: z.string().min(1),
    auth: z.string().min(1),
  }),
  scope: z.enum(['account', 'admin', 'refill']).optional(),
});

const toggleSchema = z.object({
  endpoint: z.string().url().optional(),
  enabled: z.boolean(),
});

function getClientKey(req: NextRequest, userId: string | null): string {
  if (userId) return userId;
  const forwarded = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  return forwarded || req.headers.get('x-real-ip') || 'anonymous';
}

export async function GET(req: NextRequest) {
  const session = await getCurrentUserWithProfile();
  const endpoint = req.nextUrl.searchParams.get('endpoint');
  const scope = req.nextUrl.searchParams.get('scope');
  const vapid = getPublicVapidInfo();

  try {
    const summary = await getPushSubscriptionSummary({
      userId: session?.userId ?? null,
      endpoint,
      scope,
    });

    return NextResponse.json({
      vapidConfigured: vapid.configured,
      vapidPublicKey: vapid.publicKey,
      vapidSource: vapid.source,
      dbConfigured: vapid.dbConfigured,
      authenticated: Boolean(session),
      ...summary,
    });
  } catch (err) {
    return NextResponse.json(
      {
        error: err instanceof Error ? err.message : 'Database error',
        vapidConfigured: vapid.configured,
        vapidPublicKey: vapid.publicKey,
        vapidSource: vapid.source,
        dbConfigured: vapid.dbConfigured,
      },
      { status: 500 }
    );
  }
}

export async function POST(req: NextRequest) {
  const session = await getCurrentUserWithProfile();
  const clientKey = getClientKey(req, session?.userId ?? null);

  const rl = checkRateLimit(`push-sub:${clientKey}`, 30, 60_000);
  if (!rl.allowed) {
    return NextResponse.json({ error: 'Too many requests' }, { status: 429 });
  }

  const body = await req.json().catch(() => null);
  const parsed = subscribeSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid push subscription payload' }, { status: 400 });
  }

  const vapid = getPublicVapidInfo();
  if (!vapid.configured) {
    return NextResponse.json(
      {
        error:
          'Web Push VAPID keys are not configured on the server (set NEXT_PUBLIC_VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY).',
      },
      { status: 503 }
    );
  }

  const requestedScope = parsed.data.scope;
  const resolvedScope =
    !session && requestedScope === 'account'
      ? 'refill'
      : requestedScope ?? (session ? (session.profile.role === 'admin' ? 'admin' : 'account') : 'refill');

  const userAgent = req.headers.get('user-agent') ?? null;

  try {
    const subscription = await upsertPushSubscription({
      userId: session?.userId ?? null,
      endpoint: parsed.data.endpoint,
      p256dh: parsed.data.keys.p256dh,
      auth: parsed.data.keys.auth,
      userAgent,
      scope: resolvedScope,
    });
    return NextResponse.json({ subscription, subscribed: true });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Database error' },
      { status: 500 }
    );
  }
}

export async function PATCH(req: NextRequest) {
  const session = await getCurrentUserWithProfile();

  const body = await req.json().catch(() => null);
  const parsed = toggleSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid payload' }, { status: 400 });
  }

  if (!session && !parsed.data.endpoint) {
    return NextResponse.json(
      { error: 'Subscription endpoint is required when unauthenticated.' },
      { status: 400 }
    );
  }

  try {
    await setPushSubscriptionEnabled({
      userId: session?.userId ?? null,
      endpoint: parsed.data.endpoint,
      enabled: parsed.data.enabled,
    });
    return NextResponse.json({ ok: true, enabled: parsed.data.enabled });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Database error' },
      { status: 500 }
    );
  }
}

export async function DELETE(req: NextRequest) {
  const session = await getCurrentUserWithProfile();

  const body = await req.json().catch(() => null);
  const endpoint = typeof body?.endpoint === 'string' ? body.endpoint : null;

  if (!session && !endpoint) {
    return NextResponse.json(
      { error: 'Subscription endpoint is required when unauthenticated.' },
      { status: 400 }
    );
  }

  try {
    await deletePushSubscription({
      userId: session?.userId ?? null,
      endpoint,
    });
    return NextResponse.json({ ok: true });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Database error' },
      { status: 500 }
    );
  }
}
