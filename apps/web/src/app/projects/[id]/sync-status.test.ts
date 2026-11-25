import { describe, expect, it } from 'vitest';
import { syncStatus } from './sync-status';

describe('syncStatus', () => {
  it('is null when the project has no GitHub repo', () => {
    expect(syncStatus(undefined, 0)).toBeNull();
    expect(syncStatus(undefined, 4)).toBeNull();
  });

  it('is synced when every version has a commit', () => {
    expect(syncStatus({ outOfSync: false }, 0)).toBe('synced');
  });

  it('is pending while versions lack a commit', () => {
    expect(syncStatus({ outOfSync: false }, 2)).toBe('pending');
  });

  it('reports out of sync even with pending versions', () => {
    expect(syncStatus({ outOfSync: true }, 0)).toBe('out_of_sync');
    expect(syncStatus({ outOfSync: true }, 3)).toBe('out_of_sync');
  });
});
