import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireApiAdmin } from '@/lib/auth';
import { createAdminClient } from '@/lib/supabase/admin';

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

  const admin = createAdminClient();
  const { data, error: fetchErr } = await admin
    .from('monitoring_settings')
    .select('*')
    .eq('id', 1)
    .single();

  if (fetchErr) {
    return NextResponse.json({ error: fetchErr.message }, { status: 500 });
  }

  return NextResponse.json({ settings: data });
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

  const admin = createAdminClient();
  const { data, error: updateErr } = await admin
    .from('monitoring_settings')
    .update(parsed.data)
    .eq('id', 1)
    .select('*')
    .single();

  if (updateErr) {
    return NextResponse.json({ error: updateErr.message }, { status: 500 });
  }

  return NextResponse.json({ settings: data });
}
