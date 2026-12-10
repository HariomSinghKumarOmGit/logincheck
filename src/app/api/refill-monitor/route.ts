import { NextRequest, NextResponse } from 'next/server';
import {
  getAutomationSupport,
  getMonitorSnapshot,
  importCloudSession,
  startMonitorLoop,
  stopMonitorLoop,
  triggerGitHubMonitorRun,
  updateMonitorConfig,
} from '@/lib/refill-monitor/runner';

export async function GET() {
  try {
    const snapshot = await getMonitorSnapshot();
    return NextResponse.json(snapshot);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to load monitor snapshot';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json().catch(() => ({}))) as {
      action?:
        | 'update_config'
        | 'set_cloud_enabled'
        | 'import_session'
        | 'trigger_github'
        | 'start'
        | 'stop';
      ids?: string[];
      amount?: number;
      intervalSeconds?: number;
      cloudEnabled?: boolean;
      sessionToken?: string;
    };

    if (
      body.ids !== undefined ||
      body.amount !== undefined ||
      body.intervalSeconds !== undefined ||
      body.cloudEnabled !== undefined
    ) {
      await updateMonitorConfig({
        ids: body.ids,
        amount: body.amount,
        intervalSeconds: body.intervalSeconds,
        cloudEnabled: body.cloudEnabled,
      });
    }

    if (body.action === 'import_session') {
      if (!body.sessionToken || !body.sessionToken.trim()) {
        return NextResponse.json({ error: 'Session JSON or base64 token is required.' }, { status: 400 });
      }
      const snapshot = await importCloudSession(body.sessionToken);
      return NextResponse.json(snapshot);
    }

    if (body.action === 'trigger_github') {
      const result = await triggerGitHubMonitorRun();
      const snapshot = await getMonitorSnapshot();
      return NextResponse.json(
        { ...snapshot, dispatchResult: result },
        { status: result.triggered ? 200 : 400 }
      );
    }

    if (body.action === 'start') {
      const support = getAutomationSupport();
      if (!support.supported) {
        return NextResponse.json(
          { ...(await getMonitorSnapshot()), error: support.reason ?? 'Browser automation is unavailable.' },
          { status: 400 }
        );
      }
      const snapshot = await startMonitorLoop();
      return NextResponse.json(snapshot);
    }

    if (body.action === 'stop') {
      const snapshot = await stopMonitorLoop();
      return NextResponse.json(snapshot);
    }

    return NextResponse.json(await getMonitorSnapshot());
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to process monitor action';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
