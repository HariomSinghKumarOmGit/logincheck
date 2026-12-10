import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireApiAdmin } from '@/lib/auth';
import { createAdminClient } from '@/lib/supabase/admin';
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

  const admin = createAdminClient();
  const { data, error: fetchError } = await admin
    .from('monitored_accounts')
    .select(
      'id, user_id, account_identifier, target_url, verification_method, status, monitoring_enabled, last_checked_at, last_verified_at, last_status_change_at, consecutive_failures, last_error, metadata, created_at, updated_at, encrypted_credentials, profiles(id, email, full_name, monitoring_enabled)'
    )
    .order('created_at', { ascending: false });

  if (fetchError) {
    return NextResponse.json({ error: fetchError.message }, { status: 500 });
  }

  const sanitized = (data ?? []).map((row) => {
    const { encrypted_credentials, ...rest } = row;
    return {
      ...rest,
      has_credentials: Boolean(encrypted_credentials),
    };
  });

  return NextResponse.json({ accounts: sanitized });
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

  const admin = createAdminClient();
  const { data: created, error: insertError } = await admin
    .from('monitored_accounts')
    .insert({
      user_id: data.user_id,
      account_identifier: data.account_identifier,
      target_url: data.target_url,
      verification_method: data.verification_method,
      encrypted_credentials: encryptedCredentials,
      monitoring_enabled: data.monitoring_enabled,
      metadata: data.metadata ?? {},
    })
    .select(
      'id, user_id, account_identifier, target_url, verification_method, status, monitoring_enabled, last_checked_at, last_verified_at, created_at'
    )
    .single();

  if (insertError) {
    return NextResponse.json({ error: insertError.message }, { status: 500 });
  }

  return NextResponse.json(
    { account: { ...created, has_credentials: Boolean(encryptedCredentials) } },
    { status: 201 }
  );
}
