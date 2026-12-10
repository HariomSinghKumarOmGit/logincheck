import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireApiAdmin } from '@/lib/auth';
import { createAdminClient } from '@/lib/supabase/admin';
import { encryptCredentials } from '@/lib/crypto';

const createUserSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8, 'Password must be at least 8 characters'),
  full_name: z.string().min(1),
  role: z.enum(['admin', 'user']).default('user'),
  monitoring_enabled: z.boolean().default(true),
  // Optional initial monitored account assignment
  account_identifier: z.string().optional(),
  target_url: z.string().url().optional(),
  verification_method: z.enum(['http_status', 'json_api', 'custom_webhook']).optional(),
  account_username: z.string().optional(),
  account_password: z.string().optional(),
  account_api_key: z.string().optional(),
});

export async function GET(req: NextRequest) {
  const { error } = await requireApiAdmin();
  if (error) return error;

  const search = req.nextUrl.searchParams.get('q')?.trim().toLowerCase() ?? '';
  const admin = createAdminClient();

  const { data: profiles, error: profilesError } = await admin
    .from('profiles')
    .select('*')
    .order('created_at', { ascending: false });

  if (profilesError) {
    return NextResponse.json({ error: profilesError.message }, { status: 500 });
  }

  const { data: accounts, error: accountsError } = await admin
    .from('monitored_accounts')
    .select(
      'id, user_id, account_identifier, target_url, verification_method, status, monitoring_enabled, last_checked_at, last_verified_at, last_status_change_at, consecutive_failures, last_error, metadata, created_at, updated_at, encrypted_credentials'
    );

  if (accountsError) {
    return NextResponse.json({ error: accountsError.message }, { status: 500 });
  }

  const accountsByUser = new Map<string, Record<string, unknown>[]>();
  for (const acc of accounts ?? []) {
    const { encrypted_credentials, ...safeAccount } = acc;
    const list = accountsByUser.get(acc.user_id) ?? [];
    list.push({
      ...safeAccount,
      has_credentials: Boolean(encrypted_credentials),
    });
    accountsByUser.set(acc.user_id, list);
  }

  const enriched = (profiles ?? []).map((p) => ({
    ...p,
    accounts: accountsByUser.get(p.id) ?? [],
  }));

  const filtered = search
    ? enriched.filter((u) => {
        const matchesUser =
          u.full_name.toLowerCase().includes(search) || u.email.toLowerCase().includes(search);
        const matchesAccount = u.accounts.some((a: Record<string, unknown>) =>
          String(a.account_identifier ?? '').toLowerCase().includes(search)
        );
        return matchesUser || matchesAccount;
      })
    : enriched;

  return NextResponse.json({ users: filtered });
}

export async function POST(req: NextRequest) {
  const { error } = await requireApiAdmin();
  if (error) return error;

  const body = await req.json().catch(() => null);
  const parsed = createUserSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? 'Invalid input' },
      { status: 400 }
    );
  }

  const data = parsed.data;
  const admin = createAdminClient();

  const { data: createdAuth, error: authError } = await admin.auth.admin.createUser({
    email: data.email,
    password: data.password,
    email_confirm: true,
    user_metadata: {
      full_name: data.full_name,
      role: data.role,
    },
  });

  if (authError || !createdAuth.user) {
    return NextResponse.json(
      { error: authError?.message ?? 'Failed to create auth user' },
      { status: 400 }
    );
  }

  const userId = createdAuth.user.id;

  // Ensure profile reflects role and monitoring_enabled
  await admin
    .from('profiles')
    .upsert({
      id: userId,
      email: data.email,
      full_name: data.full_name,
      role: data.role,
      monitoring_enabled: data.monitoring_enabled,
    })
    .eq('id', userId);

  // Optionally assign an initial monitored account
  if (data.account_identifier && data.target_url) {
    let encryptedCredentials: string | null = null;
    if (data.account_username || data.account_password || data.account_api_key) {
      encryptedCredentials = encryptCredentials({
        username: data.account_username || undefined,
        password: data.account_password || undefined,
        apiKey: data.account_api_key || undefined,
      });
    }

    await admin.from('monitored_accounts').insert({
      user_id: userId,
      account_identifier: data.account_identifier,
      target_url: data.target_url,
      verification_method: data.verification_method ?? 'json_api',
      encrypted_credentials: encryptedCredentials,
      monitoring_enabled: true,
    });
  }

  return NextResponse.json({ user: { id: userId, email: data.email } }, { status: 201 });
}
