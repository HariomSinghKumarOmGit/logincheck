import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireApiAuth } from '@/lib/auth';
import { createAdminClient } from '@/lib/supabase/admin';
import { checkRateLimit } from '@/lib/rate-limit';

const subscribeSchema = z.object({
  endpoint: z.string().url(),
  keys: z.object({
    p256dh: z.string().min(1),
    auth: z.string().min(1),
  }),
});

const toggleSchema = z.object({
  endpoint: z.string().url().optional(),
  enabled: z.boolean(),
});

export async function GET() {
  const { error, session } = await requireApiAuth();
  if (error || !session) return error;

  const admin = createAdminClient();
  const { data, error: fetchError } = await admin
    .from('push_subscriptions')
    .select('id, endpoint, user_agent, enabled, created_at, updated_at')
    .eq('user_id', session.userId)
    .order('created_at', { ascending: false });

  if (fetchError) {
    return NextResponse.json({ error: fetchError.message }, { status: 500 });
  }

  return NextResponse.json({ subscriptions: data ?? [] });
}

export async function POST(req: NextRequest) {
  const { error, session } = await requireApiAuth();
  if (error || !session) return error;

  const rl = checkRateLimit(`push-sub:${session.userId}`, 20, 60_000);
  if (!rl.allowed) {
    return NextResponse.json({ error: 'Too many requests' }, { status: 429 });
  }

  const body = await req.json().catch(() => null);
  const parsed = subscribeSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid push subscription payload' }, { status: 400 });
  }

  const admin = createAdminClient();
  const userAgent = req.headers.get('user-agent') ?? null;

  const { data, error: upsertError } = await admin
    .from('push_subscriptions')
    .upsert(
      {
        user_id: session.userId,
        endpoint: parsed.data.endpoint,
        p256dh: parsed.data.keys.p256dh,
        auth: parsed.data.keys.auth,
        user_agent: userAgent,
        enabled: true,
      },
      { onConflict: 'endpoint' }
    )
    .select('id, endpoint, enabled, created_at')
    .single();

  if (upsertError) {
    return NextResponse.json({ error: upsertError.message }, { status: 500 });
  }

  return NextResponse.json({ subscription: data });
}

export async function PATCH(req: NextRequest) {
  const { error, session } = await requireApiAuth();
  if (error || !session) return error;

  const body = await req.json().catch(() => null);
  const parsed = toggleSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid payload' }, { status: 400 });
  }

  const admin = createAdminClient();
  let query = admin
    .from('push_subscriptions')
    .update({ enabled: parsed.data.enabled })
    .eq('user_id', session.userId);

  if (parsed.data.endpoint) {
    query = query.eq('endpoint', parsed.data.endpoint);
  }

  const { error: updateError } = await query;
  if (updateError) {
    return NextResponse.json({ error: updateError.message }, { status: 500 });
  }

  return NextResponse.json({ ok: true, enabled: parsed.data.enabled });
}

export async function DELETE(req: NextRequest) {
  const { error, session } = await requireApiAuth();
  if (error || !session) return error;

  const body = await req.json().catch(() => null);
  const endpoint = typeof body?.endpoint === 'string' ? body.endpoint : null;

  const admin = createAdminClient();
  let query = admin.from('push_subscriptions').delete().eq('user_id', session.userId);

  if (endpoint) {
    query = query.eq('endpoint', endpoint);
  }

  const { error: deleteError } = await query;
  if (deleteError) {
    return NextResponse.json({ error: deleteError.message }, { status: 500 });
  }

  return NextResponse.json({ ok: true });
}
