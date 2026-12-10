import { redirect } from 'next/navigation';
import Link from 'next/link';
import { Activity, Bell, ShieldCheck, Clock, ArrowRight } from 'lucide-react';
import { getCurrentUserWithProfile } from '@/lib/auth';

export const instant = false;

export default async function HomePage() {
  const session = await getCurrentUserWithProfile();
  if (session) {
    redirect(session.profile.role === 'admin' ? '/admin' : '/dashboard');
  }

  return (
    <div className="min-h-screen flex flex-col bg-background text-foreground">
      <header className="border-b border-border bg-card">
        <div className="mx-auto flex h-16 max-w-6xl items-center justify-between px-4 sm:px-6">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-emerald-600 text-white">
              <Activity className="h-4 w-4" />
            </div>
            <span className="text-base font-bold tracking-tight">AccountPulse</span>
          </div>
          <div className="flex items-center gap-3">
            <Link
              href="/admin"
              className="inline-flex items-center gap-2 rounded-lg border border-border bg-card px-4 py-2 text-sm font-medium hover:bg-muted"
            >
              Admin Console
            </Link>
            <Link
              href="/login"
              className="inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
            >
              User Sign In
              <ArrowRight className="h-4 w-4" />
            </Link>
          </div>
        </div>
      </header>

      <main className="flex-1 flex items-center justify-center px-4 py-16">
        <div className="mx-auto max-w-4xl text-center space-y-8">
          <div className="inline-flex items-center gap-2 rounded-full border border-border bg-card px-3.5 py-1 text-xs font-medium text-muted-foreground">
            <span className="h-2 w-2 rounded-full bg-emerald-500 animate-pulse" />
            24/7 Cloud-Hosted Automated Monitoring
          </div>

          <h1 className="text-4xl sm:text-5xl font-bold tracking-tight">
            Monitor Account Status Continuously.
            <span className="block text-muted-foreground mt-2">
              Instant Alerts When Accounts Become Active.
            </span>
          </h1>

          <p className="mx-auto max-w-2xl text-base text-muted-foreground">
            Automated cloud worker checks every 2 minutes, encrypted credential storage at rest,
            Supabase Realtime dashboards, and background Web Push notifications even when your
            browser is closed.
          </p>

          <div className="flex flex-wrap justify-center gap-4">
            <Link
              href="/refill-monitor"
              className="inline-flex items-center gap-2 rounded-lg bg-emerald-600 px-6 py-3 text-sm font-semibold text-white hover:bg-emerald-700"
            >
              Open 1win Refill Monitor
              <ArrowRight className="h-4 w-4" />
            </Link>
            <Link
              href="/admin"
              className="inline-flex items-center gap-2 rounded-lg border border-border bg-card px-6 py-3 text-sm font-semibold hover:bg-muted"
            >
              Open Admin Console
            </Link>
            <Link
              href="/login"
              className="inline-flex items-center gap-2 rounded-lg border border-border bg-card px-6 py-3 text-sm font-semibold hover:bg-muted"
            >
              User Dashboard
            </Link>
          </div>

          <div className="grid gap-4 sm:grid-cols-3 pt-8 text-left">
            <div className="rounded-xl border border-border bg-card p-5">
              <Clock className="h-5 w-5 text-blue-500 mb-3" />
              <h3 className="font-semibold text-sm">2-Minute Cloud Cron</h3>
              <p className="mt-1 text-xs text-muted-foreground">
                Distributed lock-protected worker runs every 2 minutes independently of any open
                browser tab.
              </p>
            </div>
            <div className="rounded-xl border border-border bg-card p-5">
              <Bell className="h-5 w-5 text-emerald-500 mb-3" />
              <h3 className="font-semibold text-sm">Web Push &amp; Realtime</h3>
              <p className="mt-1 text-xs text-muted-foreground">
                Deduplicated status transition alerts delivered via Service Worker Web Push and
                Supabase Realtime.
              </p>
            </div>
            <div className="rounded-xl border border-border bg-card p-5">
              <ShieldCheck className="h-5 w-5 text-amber-500 mb-3" />
              <h3 className="font-semibold text-sm">Encrypted &amp; Isolated</h3>
              <p className="mt-1 text-xs text-muted-foreground">
                AES-256-GCM credential encryption at rest with PostgreSQL Row Level Security per
                user.
              </p>
            </div>
          </div>
        </div>
      </main>
    </div>
  );
}
