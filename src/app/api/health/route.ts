import { NextResponse } from 'next/server';
import { dbQuery } from '@/lib/db';

export async function GET() {
  try {
    const res = await dbQuery<{
      is_paused: boolean;
      last_run_at: string | null;
      next_run_at: string | null;
      last_run_status: string;
      last_run_duration_ms: number | null;
    }>(
      `select is_paused, last_run_at, next_run_at, last_run_status, last_run_duration_ms
       from public.monitoring_settings
       where id = 1
       limit 1`
    );

    const settings = res.rows[0];
    return NextResponse.json(
      {
        ok: true,
        status: settings?.is_paused ? 'paused' : 'healthy',
        monitoring: settings ?? null,
        timestamp: new Date().toISOString(),
      },
      { headers: { 'Cache-Control': 'no-store, no-cache, must-revalidate' } }
    );
  } catch (err) {
    return NextResponse.json(
      { ok: false, status: 'down', error: err instanceof Error ? err.message : 'Unknown error' },
      { status: 500, headers: { 'Cache-Control': 'no-store, no-cache, must-revalidate' } }
    );
  }
}
