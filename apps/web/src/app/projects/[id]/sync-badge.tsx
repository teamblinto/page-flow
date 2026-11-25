import { CircleAlert, CircleCheck, CircleDashed } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { SyncStatus } from './sync-status';

const BADGES = {
  synced: { label: 'Synced', icon: CircleCheck, tone: 'text-green-700' },
  pending: { label: 'Sync pending', icon: CircleDashed, tone: 'text-muted-foreground' },
  out_of_sync: { label: 'Out of sync', icon: CircleAlert, tone: 'text-destructive' },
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
    <details className="border-b px-4 py-2 text-sm" open={status === 'out_of_sync'}>
      <summary className="flex cursor-pointer items-center gap-2">
        <span className={cn('flex items-center gap-1 font-medium', tone)}>
          <Icon className="size-4" aria-hidden />
          GitHub: {label}
        </span>
        <a
          href={`https://github.com/${repo}`}
          target="_blank"
          rel="noreferrer"
          className="text-muted-foreground underline"
        >
          {repo}
        </a>
      </summary>
      <div className="mt-2 space-y-2 text-muted-foreground">
        <p>
          The builder owns the versions; GitHub is an outbound mirror. Each saved version is pushed
          to <code>{branch}</code> as one commit. Developers work on branches.
        </p>
        {status === 'out_of_sync' && (
          <p>
            Someone else pushed to <code>{branch}</code>. There is no Import: those changes do not
            come back into the builder, and the next version is committed on top of them with the
            builder&apos;s files. Push developer changes to a branch, not to <code>{branch}</code>.
          </p>
        )}
      </div>
    </details>
  );
}
