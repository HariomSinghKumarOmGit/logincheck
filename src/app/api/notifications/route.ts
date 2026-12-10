import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireApiAuth } from '@/lib/auth';
import { dbQuery } from '@/lib/db';

const markReadSchema = z.object({
  id: z.string().uuid().optional(),
  markAll: z.boolean().optional(),
});

export async function GET() {
  const { error, session } = await requireApiAuth();
  if (error || !session) return error;

  try {
    const { rows } = await dbQuery<{ is_read: boolean } & Record<string, unknown>>(
      `select * from public.notifications
       where user_id = $1
       order by created_at desc
       limit 100`,
      [session.userId]
    );

    const unreadCount = rows.filter((n) => !n.is_read).length;
    return NextResponse.json({ notifications: rows, unreadCount });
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

  const body = await req.json().catch(() => ({}));
  const parsed = markReadSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
  }

  try {
    if (parsed.data.markAll) {
      await dbQuery(
        `update public.notifications
         set is_read = true
         where user_id = $1 and is_read = false`,
        [session.userId]
      );
      return NextResponse.json({ ok: true });
    }

    if (parsed.data.id) {
      await dbQuery(
        `update public.notifications
         set is_read = true
         where id = $1 and user_id = $2`,
        [parsed.data.id, session.userId]
      );
      return NextResponse.json({ ok: true });
    }

    return NextResponse.json({ error: 'Specify id or markAll' }, { status: 400 });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Database error' },
      { status: 500 }
    );
  }
}
