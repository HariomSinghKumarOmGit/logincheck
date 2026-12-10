import { NextRequest, NextResponse } from 'next/server';
import {
  getAutomationSupport,
  getMonitorSnapshot,
  startMonitorLoop,
  stopMonitorLoop,
  updateMonitorConfig,
} from '@/lib/refill-monitor/runner';

export async function GET() {
  try {
    return NextResponse.json(getMonitorSnapshot());
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to load monitor snapshot';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json().catch(() => ({}))) as {
      action?: 'update_config' | 'start' | 'stop';
      ids?: string[];
      amount?: number;
      intervalSeconds?: number;
    };

    if (body.ids !== undefined || body.amount !== undefined || body.intervalSeconds !== undefined) {
      updateMonitorConfig({
        ids: body.ids,
        amount: body.amount,
        intervalSeconds: body.intervalSeconds,
      });
    }

    if (body.action === 'start') {
      const support = getAutomationSupport();
      if (!support.supported) {
        return NextResponse.json(
          { ...getMonitorSnapshot(), error: support.reason ?? 'Browser automation is unavailable.' },
          { status: 400 }
        );
      }
      const snapshot = await startMonitorLoop();
      return NextResponse.json(snapshot);
    }

    if (body.action === 'stop') {
      const snapshot = stopMonitorLoop();
      return NextResponse.json(snapshot);
    }

    return NextResponse.json(getMonitorSnapshot());
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to process monitor action';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
