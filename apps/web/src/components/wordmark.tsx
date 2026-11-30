import { cn } from '@/lib/utils';

export function Wordmark({ className }: { className?: string }) {
  return (
    <span className={cn('inline-flex items-center gap-2 font-semibold tracking-tight', className)}>
      <span aria-hidden className="bg-brand flex size-6 items-center justify-center rounded-md">
        <span className="size-2.5 rounded-sm bg-white" />
      </span>
      Page Flow
    </span>
  );
}
