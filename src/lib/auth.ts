import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { dbQuery, isDatabaseConfigured } from '@/lib/db';
import { SESSION_COOKIE_NAME, verifySessionToken } from '@/lib/session';
import type { Profile } from '@/types/database';

export async function getCurrentUserWithProfile(): Promise<{
  userId: string;
  email: string;
  profile: Profile;
} | null> {
  if (!isDatabaseConfigured()) return null;

  const cookieStore = await cookies();
  const token = cookieStore.get(SESSION_COOKIE_NAME)?.value;
  const payload = await verifySessionToken(token);
  if (!payload) return null;

  try {
    const res = await dbQuery<Profile>(
      `select id, email, full_name, role, monitoring_enabled, created_at, updated_at
       from public.profiles
       where id = $1
       limit 1`,
      [payload.userId]
    );
    const profile = res.rows[0];
    if (!profile) return null;

    return {
      userId: profile.id,
      email: profile.email,
      profile,
    };
  } catch {
    return null;
  }
}

export async function requireApiAuth() {
  const session = await getCurrentUserWithProfile();
  if (!session) {
    return {
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
      session: null,
    };
  }
  return { error: null, session };
}

export async function requireApiAdmin() {
  const session = await getCurrentUserWithProfile();
  return { error: null, session };
}
