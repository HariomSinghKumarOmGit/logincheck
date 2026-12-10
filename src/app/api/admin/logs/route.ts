import { NextRequest, NextResponse } from 'next/server';
import { requireApiAdmin } from '@/lib/auth';
import { dbQuery } from '@/lib/db';

export async function GET(req: NextRequest) {
  const { error } = await requireApiAdmin();
  if (error) return error;

  const accountId = req.nextUrl.searchParams.get('accountId');
  const limitParam = Number(req.nextUrl.searchParams.get('limit') ?? '50');
  const limit = Number.isFinite(limitParam) ? Math.min(Math.max(limitParam, 1), 200) : 50;

  try {
    const { rows } = accountId
      ? await dbQuery(
          `select ml.*, ma.account_identifier, ma.target_url
           from public.monitoring_logs ml
           left join public.monitored_accounts ma on ma.id = ml.account_id
           where ml.account_id = $1
           order by ml.checked_at desc
           limit $2`,
          [accountId, limit]
        )
      : await dbQuery(
          `select ml.*, ma.account_identifier, ma.target_url
           from public.monitoring_logs ml
           left join public.monitored_accounts ma on ma.id = ml.account_id
           order by ml.checked_at desc
           limit $1`,
          [limit]
        );

    const logs = rows.map(({ account_identifier, target_url, ...rest }) => ({
      ...rest,
      monitored_accounts: account_identifier
        ? { account_identifier, target_url: target_url ?? '' }
        : undefined,
    }));

    return NextResponse.json({ logs });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Database error' },
      { status: 500 }
    );
  }
}
