import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireApiAdmin } from '@/lib/auth';
import { createAdminClient } from '@/lib/supabase/admin';
import { encryptCredentials } from '@/lib/crypto';

const updateAccountSchema = z.object({
  user_id: z.string().uuid().optional(),
  account_identifier: z.string().min(1).optional(),
  target_url: z.string().url().optional(),
  verification_method: z.enum(['http_status', 'json_api', 'custom_webhook']).optional(),
  monitoring_enabled: z.boolean().optional(),
  username: z.string().optional(),
  password: z.string().optional(),
  apiKey: z.string().optional(),
  bearerToken: z.string().optional(),
  clear_credentials: z.boolean().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const { error } = await requireApiAdmin();
  if (error) return error;

  const { id } = await context.params;
  const body = await req.json().catch(() => null);
  const parsed = updateAccountSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? 'Invalid update payload' },
      { status: 400 }
    );
  }

  const data = parsed.data;
  const updates: Record<string, unknown> = {};

  if (data.user_id !== undefined) updates.user_id = data.user_id;
  if (data.account_identifier !== undefined) updates.account_identifier = data.account_identifier;
  if (data.target_url !== undefined) updates.target_url = data.target_url;
  if (data.verification_method !== undefined) updates.verification_method = data.verification_method;
  if (data.monitoring_enabled !== undefined) updates.monitoring_enabled = data.monitoring_enabled;
  if (data.metadata !== undefined) updates.metadata = data.metadata;

  if (data.clear_credentials) {
    updates.encrypted_credentials = null;
  } else if (data.username || data.password || data.apiKey || data.bearerToken) {
    updates.encrypted_credentials = encryptCredentials({
      username: data.username || undefined,
      password: data.password || undefined,
      apiKey: data.apiKey || undefined,
      bearerToken: data.bearerToken || undefined,
    });
  }

  const admin = createAdminClient();
  const { data: updated, error: updateError } = await admin
    .from('monitored_accounts')
    .update(updates)
    .eq('id', id)
    .select(
      'id, user_id, account_identifier, target_url, verification_method, status, monitoring_enabled, last_checked_at, last_verified_at, encrypted_credentials'
    )
    .single();

  if (updateError || !updated) {
    return NextResponse.json(
      { error: updateError?.message ?? 'Account not found' },
      { status: updateError ? 500 : 404 }
    );
  }

  const { encrypted_credentials, ...safe } = updated;
  return NextResponse.json({
    account: { ...safe, has_credentials: Boolean(encrypted_credentials) },
  });
}

export async function DELETE(
  _req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const { error } = await requireApiAdmin();
  if (error) return error;

  const { id } = await context.params;
  const admin = createAdminClient();
  const { error: deleteErr } = await admin.from('monitored_accounts').delete().eq('id', id);

  if (deleteErr) {
    return NextResponse.json({ error: deleteErr.message }, { status: 500 });
  }

  return NextResponse.json({ ok: true });
}
