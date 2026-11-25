export type SyncStatus = 'synced' | 'pending' | 'out_of_sync';

// An external push to the branch outranks unpushed versions: the mirror no longer matches the builder.
export function syncStatus(repo: { outOfSync: boolean }, pendingVersions: number): SyncStatus {
  if (repo.outOfSync) return 'out_of_sync';
  return pendingVersions > 0 ? 'pending' : 'synced';
}
