import { NextResponse } from 'next/server';
import { createAdminClient } from '@/lib/supabase/admin';

export async function GET() {
  try {
    const admin = createAdminClient();
    const { data: settings, error } = await admin
      .from('monitoring_settings')
      .select('is_paused, last_run_at, next_run_at, last_run_status, last_run_duration_ms')
      .eq('id', 1)
      .single();

    if (error) {
      return NextResponse.json(
        { ok: false, status: 'degraded', error: error.message },
        { status: 503 }
      );
    }

    return NextResponse.json({
      ok: true,
      status: settings?.is_paused ? 'paused' : 'healthy',
      monitoring: settings,
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    return NextResponse.json(
      { ok: false, status: 'down', error: err instanceof Error ? err.message : 'Unknown error' },
      { status: 500 }
    );
  }
}
