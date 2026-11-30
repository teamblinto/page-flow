import { CircleAlert, CircleCheck, CircleDashed } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { SyncStatus } from './sync-status';

const BADGES = {
  synced: { label: 'Synced', icon: CircleCheck, tone: 'text-success' },
  pending: { label: 'Sync pending', icon: CircleDashed, tone: 'text-muted-foreground' },
  out_of_sync: {
    label: 'Out of sync',
    icon: CircleAlert,
    tone: 'text-destructive border-destructive/30 bg-destructive/5',
  },
} as const;

export function SyncBadge({
  status,
  owner,
  name,
  branch,
}: {
  status: SyncStatus;
  owner: string;
  name: string;
  branch: string;
}) {
  const { label, icon: Icon, tone } = BADGES[status];
  const repo = `${owner}/${name}`;
  return (
    // Closed by default: the red pill flags out-of-sync; an open popover would cover the tabs.
    <details className="relative shrink-0 text-sm">
      <summary
        className={cn(
          'bg-card hover:bg-accent focus-visible:ring-ring/50 flex h-7 cursor-pointer list-none items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium transition-colors outline-none focus-visible:ring-[3px] [&::-webkit-details-marker]:hidden',
          tone,
        )}
      >
        <Icon className="size-3.5" aria-hidden />
        <span className="max-sm:sr-only">GitHub: {label}</span>
      </summary>
      <div className="bg-popover text-muted-foreground animate-enter absolute top-full left-0 z-20 mt-2 w-80 max-w-[calc(100vw-2rem)] space-y-2 rounded-xl border p-4 shadow-lg">
        <a
          href={`https://github.com/${repo}`}
          target="_blank"
          rel="noreferrer"
          className="text-foreground font-medium underline-offset-4 hover:underline"
        >
          {repo}
        </a>
        <p>
          The builder owns the versions; GitHub is an outbound mirror. Each saved version is pushed
          to <code>{branch}</code> as one commit. Developers work on branches.
        </p>
        {status === 'out_of_sync' && (
          <p className="text-destructive">
            Someone else pushed to <code>{branch}</code>. There is no Import: those changes do not
            come back into the builder, and the next version is committed on top of them with the
            builder&apos;s files. Push developer changes to a branch, not to <code>{branch}</code>.
          </p>
        )}
      </div>
    </details>
  );
}
