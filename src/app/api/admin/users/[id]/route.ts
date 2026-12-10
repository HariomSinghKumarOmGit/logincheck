import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireApiAdmin } from '@/lib/auth';
import { createAdminClient } from '@/lib/supabase/admin';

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
  const admin = createAdminClient();

  if (data.email || data.password || data.full_name || data.role) {
    const authUpdates: {
      email?: string;
      password?: string;
      user_metadata?: Record<string, unknown>;
    } = {};
    if (data.email) authUpdates.email = data.email;
    if (data.password) authUpdates.password = data.password;
    if (data.full_name || data.role) {
      authUpdates.user_metadata = {
        ...(data.full_name ? { full_name: data.full_name } : {}),
        ...(data.role ? { role: data.role } : {}),
      };
    }

    const { error: authErr } = await admin.auth.admin.updateUserById(id, authUpdates);
    if (authErr) {
      return NextResponse.json({ error: authErr.message }, { status: 400 });
    }
  }

  const profileUpdates: Record<string, unknown> = {};
  if (data.full_name !== undefined) profileUpdates.full_name = data.full_name;
  if (data.email !== undefined) profileUpdates.email = data.email;
  if (data.role !== undefined) profileUpdates.role = data.role;
  if (data.monitoring_enabled !== undefined) {
    profileUpdates.monitoring_enabled = data.monitoring_enabled;
  }

  if (Object.keys(profileUpdates).length > 0) {
    const { error: profileErr } = await admin
      .from('profiles')
      .update(profileUpdates)
      .eq('id', id);
    if (profileErr) {
      return NextResponse.json({ error: profileErr.message }, { status: 500 });
    }
  }

  return NextResponse.json({ ok: true });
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

  const admin = createAdminClient();
  const { error: deleteErr } = await admin.auth.admin.deleteUser(id);
  if (deleteErr) {
    return NextResponse.json({ error: deleteErr.message }, { status: 400 });
  }

  return NextResponse.json({ ok: true });
}
