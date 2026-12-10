import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireApiAdmin } from '@/lib/auth';
import { dbQuery } from '@/lib/db';
import { hashPassword } from '@/lib/password';

const updateUserSchema = z.object({
  full_name: z.string().min(1).optional(),
  email: z.string().email().optional(),
  role: z.enum(['admin', 'user']).optional(),
  monitoring_enabled: z.boolean().optional(),
  password: z.string().min(8).optional(),
});

export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const { error } = await requireApiAdmin();
  if (error) return error;

  const { id } = await context.params;
  const body = await req.json().catch(() => null);
  const parsed = updateUserSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? 'Invalid input' },
      { status: 400 }
    );
  }

  const data = parsed.data;
  const setClauses: string[] = [];
  const values: unknown[] = [];

  const addField = (col: string, val: unknown) => {
    values.push(val);
    setClauses.push(`${col} = $${values.length}`);
  };

  if (data.full_name !== undefined) addField('full_name', data.full_name);
  if (data.email !== undefined) addField('email', data.email.trim().toLowerCase());
  if (data.role !== undefined) addField('role', data.role);
  if (data.monitoring_enabled !== undefined) addField('monitoring_enabled', data.monitoring_enabled);
  if (data.password !== undefined) addField('password_hash', hashPassword(data.password));

  if (setClauses.length === 0) {
    return NextResponse.json({ ok: true });
  }

  values.push(id);
  try {
    await dbQuery(
      `update public.profiles
       set ${setClauses.join(', ')}, updated_at = now()
       where id = $${values.length}`,
      values
    );
    return NextResponse.json({ ok: true });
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
  const { error, session } = await requireApiAdmin();
  if (error) return error;

  const { id } = await context.params;
  if (session && id === session.userId) {
    return NextResponse.json(
      { error: 'You cannot delete your own active admin account.' },
      { status: 400 }
    );
  }

  try {
    await dbQuery(`delete from public.profiles where id = $1`, [id]);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Database error' },
      { status: 500 }
    );
  }
}
