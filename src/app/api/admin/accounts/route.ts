import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireApiAdmin } from '@/lib/auth';
import { dbQuery } from '@/lib/db';
import { encryptCredentials } from '@/lib/crypto';

const createAccountSchema = z.object({
  user_id: z.string().uuid(),
  account_identifier: z.string().min(1),
  target_url: z.string().url(),
  verification_method: z.enum(['http_status', 'json_api', 'custom_webhook']).default('json_api'),
  monitoring_enabled: z.boolean().default(true),
  username: z.string().optional(),
  password: z.string().optional(),
  apiKey: z.string().optional(),
  bearerToken: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export async function GET() {
  const { error } = await requireApiAdmin();
  if (error) return error;

  try {
    const { rows } = await dbQuery(
      `select ma.id, ma.user_id, ma.account_identifier, ma.target_url, ma.verification_method,
              ma.status, ma.monitoring_enabled, ma.last_checked_at, ma.last_verified_at,
              ma.last_status_change_at, ma.consecutive_failures, ma.last_error, ma.metadata,
              ma.created_at, ma.updated_at, ma.encrypted_credentials,
              p.id as profile_id, p.email as profile_email, p.full_name as profile_full_name,
              p.monitoring_enabled as profile_monitoring_enabled
       from public.monitored_accounts ma
       left join public.profiles p on p.id = ma.user_id
       order by ma.created_at desc`
    );

    const sanitized = rows.map((row) => {
      const {
        encrypted_credentials,
        profile_id,
        profile_email,
        profile_full_name,
        profile_monitoring_enabled,
        ...rest
      } = row;
      return {
        ...rest,
        has_credentials: Boolean(encrypted_credentials),
        profiles: profile_id
          ? {
              id: profile_id,
              email: profile_email,
              full_name: profile_full_name,
              monitoring_enabled: profile_monitoring_enabled,
            }
          : undefined,
      };
    });

    return NextResponse.json({ accounts: sanitized });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Database error' },
      { status: 500 }
    );
  }
}

export async function POST(req: NextRequest) {
  const { error } = await requireApiAdmin();
  if (error) return error;

  const body = await req.json().catch(() => null);
  const parsed = createAccountSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? 'Invalid account payload' },
      { status: 400 }
    );
  }

  const data = parsed.data;
  let encryptedCredentials: string | null = null;
  if (data.username || data.password || data.apiKey || data.bearerToken) {
    encryptedCredentials = encryptCredentials({
      username: data.username || undefined,
      password: data.password || undefined,
      apiKey: data.apiKey || undefined,
      bearerToken: data.bearerToken || undefined,
    });
  }

  try {
    const { rows } = await dbQuery(
      `insert into public.monitored_accounts
         (user_id, account_identifier, target_url, verification_method, encrypted_credentials, monitoring_enabled, metadata)
       values ($1, $2, $3, $4, $5, $6, $7::jsonb)
       returning id, user_id, account_identifier, target_url, verification_method, status, monitoring_enabled, last_checked_at, last_verified_at, created_at`,
      [
        data.user_id,
        data.account_identifier,
        data.target_url,
        data.verification_method,
        encryptedCredentials,
        data.monitoring_enabled,
        JSON.stringify(data.metadata ?? {}),
      ]
    );

    return NextResponse.json(
      { account: { ...rows[0], has_credentials: Boolean(encryptedCredentials) } },
      { status: 201 }
    );
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Database error' },
      { status: 500 }
    );
  }
}
