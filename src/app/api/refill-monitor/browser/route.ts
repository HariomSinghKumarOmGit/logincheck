import { NextRequest, NextResponse } from 'next/server';
import {
  closeLoginBrowser,
  getAutomationSupport,
  getMonitorSnapshot,
  openLoginBrowser,
  syncLocalSessionToCloud,
} from '@/lib/refill-monitor/runner';

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json().catch(() => ({}))) as {
      action?: 'open' | 'close' | 'sync_session';
    };

    if (body.action === 'close') {
      const snapshot = await closeLoginBrowser();
      return NextResponse.json(snapshot);
    }

    const support = getAutomationSupport();
    if (!support.supported) {
      return NextResponse.json(
        { ...(await getMonitorSnapshot()), error: support.reason ?? 'Browser automation is unavailable.' },
        { status: 400 }
      );
    }

    if (body.action === 'sync_session') {
      const snapshot = await syncLocalSessionToCloud();
      return NextResponse.json(snapshot);
    }

    const snapshot = await openLoginBrowser();
    return NextResponse.json(snapshot);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to control Chrome window';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
