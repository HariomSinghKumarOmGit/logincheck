import type { AccountStatus } from '@/types/database';
import { cn } from '@/lib/utils';

const statusConfig: Record<
  AccountStatus,
  { label: string; badgeClass: string; dotClass: string }
> = {
  ACTIVE: {
    label: 'ACTIVE',
    badgeClass:
      'bg-emerald-500/15 text-emerald-700 dark:text-emerald-400 border border-emerald-500/30',
    dotClass: 'bg-emerald-500',
  },
  BLOCKED: {
    label: 'BLOCKED',
    badgeClass: 'bg-red-500/15 text-red-700 dark:text-red-400 border border-red-500/30',
    dotClass: 'bg-red-500',
  },
  UNKNOWN: {
    label: 'UNKNOWN',
    badgeClass:
      'bg-slate-500/15 text-slate-700 dark:text-slate-300 border border-slate-500/30',
    dotClass: 'bg-slate-400',
  },
  CHECKING: {
    label: 'CHECKING',
    badgeClass: 'bg-blue-500/15 text-blue-700 dark:text-blue-400 border border-blue-500/30',
    dotClass: 'bg-blue-500 animate-pulse',
  },
};

export function StatusBadge({
  status,
  size = 'sm',
}: {
  status: AccountStatus;
  size?: 'sm' | 'lg';
}) {
  const cfg = statusConfig[status] ?? statusConfig.UNKNOWN;

  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 rounded-full font-semibold tracking-wide',
        size === 'sm' ? 'px-2.5 py-0.5 text-xs' : 'px-3.5 py-1.5 text-sm',
        cfg.badgeClass
      )}
    >
      <span className={cn('h-2 w-2 rounded-full', cfg.dotClass)} />
      {cfg.label}
    </span>
  );
}
