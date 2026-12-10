import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { dbQuery } from '@/lib/db';
import { verifyPassword } from '@/lib/password';
import { getSessionCookieOptions, signSessionToken } from '@/lib/session';

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const parsed = loginSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: 'Invalid email or password format' }, { status: 400 });
    }

    const email = parsed.data.email.trim().toLowerCase();
    const res = await dbQuery<{
      id: string;
      email: string;
      role: 'admin' | 'user';
      password_hash: string | null;
    }>(
      `select id, email, role, password_hash
       from public.profiles
       where lower(email) = $1
       limit 1`,
      [email]
    );

    const user = res.rows[0];
    if (!user || !verifyPassword(parsed.data.password, user.password_hash)) {
      return NextResponse.json({ error: 'Invalid email or password' }, { status: 401 });
    }

    const token = await signSessionToken({
      userId: user.id,
      email: user.email,
      role: user.role,
    });

    const response = NextResponse.json({
      user: { id: user.id, email: user.email, role: user.role },
    });
    response.cookies.set({
      ...getSessionCookieOptions(),
      value: token,
    });
    return response;
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Failed to sign in' },
      { status: 500 }
    );
  }
}
