import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireApiAuth } from '@/lib/auth';
import { createAdminClient } from '@/lib/supabase/admin';

const markReadSchema = z.object({
  id: z.string().uuid().optional(),
  markAll: z.boolean().optional(),
});

export async function GET() {
  const { error, session } = await requireApiAuth();
  if (error || !session) return error;

  const admin = createAdminClient();
  const { data, error: fetchError } = await admin
    .from('notifications')
    .select('*')
    .eq('user_id', session.userId)
    .order('created_at', { ascending: false })
    .limit(100);

  if (fetchError) {
    return NextResponse.json({ error: fetchError.message }, { status: 500 });
  }

  const unreadCount = (data ?? []).filter((n) => !n.is_read).length;
  return NextResponse.json({ notifications: data ?? [], unreadCount });
}

export async function PATCH(req: NextRequest) {
  const { error, session } = await requireApiAuth();
  if (error || !session) return error;

  const body = await req.json().catch(() => ({}));
  const parsed = markReadSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
  }

  const admin = createAdminClient();

  if (parsed.data.markAll) {
    const { error: updateError } = await admin
      .from('notifications')
      .update({ is_read: true })
      .eq('user_id', session.userId)
      .eq('is_read', false);

    if (updateError) {
      return NextResponse.json({ error: updateError.message }, { status: 500 });
    }
    return NextResponse.json({ ok: true });
  }

  if (parsed.data.id) {
    const { error: updateError } = await admin
      .from('notifications')
      .update({ is_read: true })
      .eq('id', parsed.data.id)
      .eq('user_id', session.userId);

    if (updateError) {
      return NextResponse.json({ error: updateError.message }, { status: 500 });
    }
    return NextResponse.json({ ok: true });
  }

  return NextResponse.json({ error: 'Specify id or markAll' }, { status: 400 });
}
