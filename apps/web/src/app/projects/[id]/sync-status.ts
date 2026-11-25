export type SyncStatus = 'synced' | 'pending' | 'out_of_sync';

// No github_repos row means GitHub is not set up for the project: null, so no badge.
// An external push to the branch outranks unpushed versions: the mirror no longer matches the builder.
export function syncStatus(
  repo: { outOfSync: boolean } | undefined,
  pendingVersions: number,
): SyncStatus | null {
  if (!repo) return null;
  if (repo.outOfSync) return 'out_of_sync';
  return pendingVersions > 0 ? 'pending' : 'synced';
}
