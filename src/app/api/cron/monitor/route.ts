import { NextRequest, NextResponse } from 'next/server';
import { runMonitoringCycle } from '@/lib/monitoring/engine';
import { requireApiAdmin } from '@/lib/auth';

export const maxDuration = 60;

function isValidCronRequest(req: NextRequest): boolean {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) return false;

  const authHeader = req.headers.get('authorization');
  const querySecret = req.nextUrl.searchParams.get('secret');
  return authHeader === `Bearer ${cronSecret}` || querySecret === cronSecret;
}

export async function GET(req: NextRequest) {
  if (!isValidCronRequest(req)) {
    return NextResponse.json({ error: 'Unauthorized cron invocation' }, { status: 401 });
  }

  const summary = await runMonitoringCycle({ trigger: 'cron' });
  return NextResponse.json(summary, { status: summary.acquired ? 200 : 409 });
}

export async function POST(req: NextRequest) {
  // Allow either CRON_SECRET or authenticated admin triggering a manual check
  if (isValidCronRequest(req)) {
    const summary = await runMonitoringCycle({ trigger: 'cron' });
    return NextResponse.json(summary, { status: summary.acquired ? 200 : 409 });
  }

  const { error } = await requireApiAdmin();
  if (error) return error;

  const summary = await runMonitoringCycle({ trigger: 'manual' });
  return NextResponse.json(summary, { status: summary.acquired ? 200 : 409 });
}
