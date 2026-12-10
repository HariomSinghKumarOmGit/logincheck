import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireApiAdmin } from '@/lib/auth';
import { dbQuery } from '@/lib/db';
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
  const setClauses: string[] = [];
  const values: unknown[] = [];

  const addField = (col: string, val: unknown, cast = '') => {
    values.push(val);
    setClauses.push(`${col} = $${values.length}${cast}`);
  };

  if (data.user_id !== undefined) addField('user_id', data.user_id);
  if (data.account_identifier !== undefined) addField('account_identifier', data.account_identifier);
  if (data.target_url !== undefined) addField('target_url', data.target_url);
  if (data.verification_method !== undefined) {
    addField('verification_method', data.verification_method);
  }
  if (data.monitoring_enabled !== undefined) addField('monitoring_enabled', data.monitoring_enabled);
  if (data.metadata !== undefined) addField('metadata', JSON.stringify(data.metadata), '::jsonb');

  if (data.clear_credentials) {
    addField('encrypted_credentials', null);
  } else if (data.username || data.password || data.apiKey || data.bearerToken) {
    addField(
      'encrypted_credentials',
      encryptCredentials({
        username: data.username || undefined,
        password: data.password || undefined,
        apiKey: data.apiKey || undefined,
        bearerToken: data.bearerToken || undefined,
      })
    );
  }

  if (setClauses.length === 0) {
    return NextResponse.json({ error: 'No fields to update' }, { status: 400 });
  }

  values.push(id);
  try {
    const { rows } = await dbQuery<{ encrypted_credentials: string | null } & Record<string, unknown>>(
      `update public.monitored_accounts
       set ${setClauses.join(', ')}, updated_at = now()
       where id = $${values.length}
       returning id, user_id, account_identifier, target_url, verification_method, status, monitoring_enabled, last_checked_at, last_verified_at, encrypted_credentials`,
      values
    );

    const updated = rows[0];
    if (!updated) {
      return NextResponse.json({ error: 'Account not found' }, { status: 404 });
    }

    const { encrypted_credentials, ...safe } = updated;
    return NextResponse.json({
      account: { ...safe, has_credentials: Boolean(encrypted_credentials) },
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Database error' },
      { status: 500 }
    );
  }
}

export async function DELETE(
  _req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const { error } = await requireApiAdmin();
  if (error) return error;

  const { id } = await context.params;
  try {
    await dbQuery(`delete from public.monitored_accounts where id = $1`, [id]);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Database error' },
      { status: 500 }
    );
  }
}
