import { NextRequest, NextResponse } from 'next/server';

/**
 * Built-in authorized test endpoint for verifying the monitoring pipeline end-to-end.
 * Returns ACTIVE by default, or BLOCKED if account_id includes "blocked".
 */
export async function GET(req: NextRequest) {
  const accountId = req.nextUrl.searchParams.get('account_id') ?? 'demo-account';
  const normalized = accountId.toLowerCase();

  if (normalized.includes('blocked')) {
    return NextResponse.json({
      account_id: accountId,
      status: 'BLOCKED',
      checked_at: new Date().toISOString(),
    });
  }

  if (normalized.includes('unknown')) {
    return NextResponse.json(
      { account_id: accountId, status: 'UNKNOWN' },
      { status: 503 }
    );
  }

  return NextResponse.json({
    account_id: accountId,
    status: 'ACTIVE',
    checked_at: new Date().toISOString(),
  });
}
