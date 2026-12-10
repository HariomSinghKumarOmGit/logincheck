import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireApiAdmin } from '@/lib/auth';
import { dbQuery } from '@/lib/db';
import { encryptCredentials } from '@/lib/crypto';
import { hashPassword } from '@/lib/password';

const createUserSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8, 'Password must be at least 8 characters'),
  full_name: z.string().min(1),
  role: z.enum(['admin', 'user']).default('user'),
  monitoring_enabled: z.boolean().default(true),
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

  try {
    const [profilesRes, accountsRes] = await Promise.all([
      dbQuery<{
        id: string;
        email: string;
        full_name: string;
        role: string;
        monitoring_enabled: boolean;
        created_at: string;
        updated_at: string;
      }>(
        `select id, email, full_name, role, monitoring_enabled, created_at, updated_at
         from public.profiles
         order by created_at desc`
      ),
      dbQuery<{ user_id: string; encrypted_credentials: string | null } & Record<string, unknown>>(
        `select id, user_id, account_identifier, target_url, verification_method, status,
                monitoring_enabled, last_checked_at, last_verified_at, last_status_change_at,
                consecutive_failures, last_error, metadata, created_at, updated_at, encrypted_credentials
         from public.monitored_accounts`
      ),
    ]);

    const accountsByUser = new Map<string, Record<string, unknown>[]>();
    for (const acc of accountsRes.rows) {
      const { encrypted_credentials, ...safeAccount } = acc;
      const list = accountsByUser.get(acc.user_id) ?? [];
      list.push({
        ...safeAccount,
        has_credentials: Boolean(encrypted_credentials),
      });
      accountsByUser.set(acc.user_id, list);
    }

    const enriched = profilesRes.rows.map((p) => ({
      ...p,
      accounts: accountsByUser.get(p.id) ?? [],
    }));

    const filtered = search
      ? enriched.filter((u) => {
          const matchesUser =
            u.full_name.toLowerCase().includes(search) || u.email.toLowerCase().includes(search);
          const matchesAccount = u.accounts.some((a) =>
            String(a.account_identifier ?? '').toLowerCase().includes(search)
          );
          return matchesUser || matchesAccount;
        })
      : enriched;

    return NextResponse.json({ users: filtered });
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
  const parsed = createUserSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? 'Invalid input' },
      { status: 400 }
    );
  }

  const data = parsed.data;
  const email = data.email.trim().toLowerCase();
  const passwordHash = hashPassword(data.password);

  try {
    const userRes = await dbQuery<{ id: string; email: string }>(
      `insert into public.profiles (email, full_name, password_hash, role, monitoring_enabled)
       values ($1, $2, $3, $4, $5)
       returning id, email`,
      [email, data.full_name, passwordHash, data.role, data.monitoring_enabled]
    );

    const createdUser = userRes.rows[0];
    if (!createdUser) {
      return NextResponse.json({ error: 'Failed to create user' }, { status: 500 });
    }

    if (data.account_identifier && data.target_url) {
      let encryptedCredentials: string | null = null;
      if (data.account_username || data.account_password || data.account_api_key) {
        encryptedCredentials = encryptCredentials({
          username: data.account_username || undefined,
          password: data.account_password || undefined,
          apiKey: data.account_api_key || undefined,
        });
      }

      await dbQuery(
        `insert into public.monitored_accounts
           (user_id, account_identifier, target_url, verification_method, encrypted_credentials, monitoring_enabled)
         values ($1, $2, $3, $4, $5, true)`,
        [
          createdUser.id,
          data.account_identifier,
          data.target_url,
          data.verification_method ?? 'json_api',
          encryptedCredentials,
        ]
      );
    }

    return NextResponse.json({ user: createdUser }, { status: 201 });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to create user';
    const status = message.toLowerCase().includes('unique') ? 409 : 400;
    return NextResponse.json({ error: message }, { status });
  }
}
