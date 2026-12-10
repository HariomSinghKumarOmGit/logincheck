import { NextRequest, NextResponse } from 'next/server';
import {
  closeLoginBrowser,
  getAutomationSupport,
  getMonitorSnapshot,
  openLoginBrowser,
} from '@/lib/refill-monitor/runner';

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json().catch(() => ({}))) as { action?: 'open' | 'close' };
    if (body.action === 'close') {
      const snapshot = await closeLoginBrowser();
      return NextResponse.json(snapshot);
    }

    const support = getAutomationSupport();
    if (!support.supported) {
      return NextResponse.json(
        { ...getMonitorSnapshot(), error: support.reason ?? 'Browser automation is unavailable.' },
        { status: 400 }
      );
    }

    const snapshot = await openLoginBrowser();
    return NextResponse.json(snapshot);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to control Chrome window';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
