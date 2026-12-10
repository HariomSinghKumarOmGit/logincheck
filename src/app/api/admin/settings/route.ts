import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireApiAdmin } from '@/lib/auth';
import { dbQuery } from '@/lib/db';

const settingsSchema = z.object({
  default_target_url: z.string().url().optional(),
  interval_seconds: z.number().int().min(30).max(86400).optional(),
  request_timeout_ms: z.number().int().min(1000).max(30000).optional(),
  max_retries: z.number().int().min(0).max(5).optional(),
  concurrency_limit: z.number().int().min(1).max(20).optional(),
  is_paused: z.boolean().optional(),
});

export async function GET() {
  const { error } = await requireApiAdmin();
  if (error) return error;

  try {
    const { rows } = await dbQuery(
      `select * from public.monitoring_settings where id = 1 limit 1`
    );
    return NextResponse.json({ settings: rows[0] ?? null });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Database error' },
      { status: 500 }
    );
  }
}

export async function PATCH(req: NextRequest) {
  const { error } = await requireApiAdmin();
  if (error) return error;

  const body = await req.json().catch(() => null);
  const parsed = settingsSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? 'Invalid settings' },
      { status: 400 }
    );
  }

  const entries = Object.entries(parsed.data).filter(([, v]) => v !== undefined);
  if (entries.length === 0) {
    return NextResponse.json({ error: 'No fields to update' }, { status: 400 });
  }

  const setClauses = entries.map(([k], idx) => `${k} = $${idx + 1}`);
  const values = entries.map(([, v]) => v);

  try {
    const { rows } = await dbQuery(
      `update public.monitoring_settings
       set ${setClauses.join(', ')}, updated_at = now()
       where id = 1
       returning *`,
      values
    );
    return NextResponse.json({ settings: rows[0] });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Database error' },
      { status: 500 }
    );
  }
}
