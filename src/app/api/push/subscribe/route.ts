import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireApiAuth } from '@/lib/auth';
import { dbQuery } from '@/lib/db';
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

  try {
    const { rows } = await dbQuery(
      `select id, endpoint, user_agent, enabled, created_at, updated_at
       from public.push_subscriptions
       where user_id = $1
       order by created_at desc`,
      [session.userId]
    );
    return NextResponse.json({ subscriptions: rows });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Database error' },
      { status: 500 }
    );
  }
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

  const userAgent = req.headers.get('user-agent') ?? null;

  try {
    const { rows } = await dbQuery(
      `insert into public.push_subscriptions (user_id, endpoint, p256dh, auth, user_agent, enabled)
       values ($1, $2, $3, $4, $5, true)
       on conflict (endpoint) do update
         set user_id = excluded.user_id,
             p256dh = excluded.p256dh,
             auth = excluded.auth,
             user_agent = excluded.user_agent,
             enabled = true,
             updated_at = now()
       returning id, endpoint, enabled, created_at`,
      [session.userId, parsed.data.endpoint, parsed.data.keys.p256dh, parsed.data.keys.auth, userAgent]
    );
    return NextResponse.json({ subscription: rows[0] });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Database error' },
      { status: 500 }
    );
  }
}

export async function PATCH(req: NextRequest) {
  const { error, session } = await requireApiAuth();
  if (error || !session) return error;

  const body = await req.json().catch(() => null);
  const parsed = toggleSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid payload' }, { status: 400 });
  }

  try {
    if (parsed.data.endpoint) {
      await dbQuery(
        `update public.push_subscriptions
         set enabled = $1, updated_at = now()
         where user_id = $2 and endpoint = $3`,
        [parsed.data.enabled, session.userId, parsed.data.endpoint]
      );
    } else {
      await dbQuery(
        `update public.push_subscriptions
         set enabled = $1, updated_at = now()
         where user_id = $2`,
        [parsed.data.enabled, session.userId]
      );
    }
    return NextResponse.json({ ok: true, enabled: parsed.data.enabled });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Database error' },
      { status: 500 }
    );
  }
}

export async function DELETE(req: NextRequest) {
  const { error, session } = await requireApiAuth();
  if (error || !session) return error;

  const body = await req.json().catch(() => null);
  const endpoint = typeof body?.endpoint === 'string' ? body.endpoint : null;

  try {
    if (endpoint) {
      await dbQuery(
        `delete from public.push_subscriptions where user_id = $1 and endpoint = $2`,
        [session.userId, endpoint]
      );
    } else {
      await dbQuery(`delete from public.push_subscriptions where user_id = $1`, [session.userId]);
    }
    return NextResponse.json({ ok: true });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Database error' },
      { status: 500 }
    );
  }
}
