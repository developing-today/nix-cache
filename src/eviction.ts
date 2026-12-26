// Retention / LRU eviction planning for the nix-cache daily sweep.
//
// Issue #7: churned objects accumulate (~30 GB/mo per BENCHMARK.md) because
// the daily cron only ever swept orphans. This module is the pure policy
// half of the fix: given the D1 artifact rows, decide what the sweep
// evicts. It has no Workers imports so it can be unit-tested anywhere.
//
// Policy:
//   - Age: an artifact whose first-seen time (D1 created_at; upserts do
//     not refresh it) is older than maxAgeDays is evicted.
//   - Size (LRU): if the surviving artifacts still total more than
//     maxTotalBytes (> 0 enables the cap), evict oldest-first until the
//     total is at or under the cap.
//   - A per-run cap (maxEvictionsPerRun) bounds one cron run's work;
//     whatever remains is picked up by the next day's run.

export interface ArtifactRow {
  hash: string;
  url: string;
  fileSize: number;
  createdAt: number; // unixepoch seconds, first seen
}

export interface RetentionPolicy {
  maxAgeDays: number;
  maxTotalBytes: number; // 0 = no size cap
  maxEvictionsPerRun: number;
}

export const DEFAULT_POLICY: RetentionPolicy = {
  maxAgeDays: 90,
  maxTotalBytes: 0,
  maxEvictionsPerRun: 500,
};

export function planEvictions(
  rows: ArtifactRow[],
  nowEpochSec: number,
  policy: RetentionPolicy,
): { evict: ArtifactRow[]; keptBytes: number } {
  const sorted = [...rows].sort((a, b) => a.createdAt - b.createdAt);
  const maxAgeSec = policy.maxAgeDays * 86400;
  const evict: ArtifactRow[] = [];
  const kept: ArtifactRow[] = [];
  for (const r of sorted) {
    if (nowEpochSec - r.createdAt > maxAgeSec) evict.push(r);
    else kept.push(r);
  }
  let keptBytes = kept.reduce((s, r) => s + r.fileSize, 0);
  if (policy.maxTotalBytes > 0) {
    // kept is oldest-first, so shifting from the front is LRU eviction.
    while (kept.length > 0 && keptBytes > policy.maxTotalBytes) {
      const r = kept.shift()!;
      evict.push(r);
      keptBytes -= r.fileSize;
    }
  }
  evict.sort((a, b) => a.createdAt - b.createdAt);
  return { evict: evict.slice(0, policy.maxEvictionsPerRun), keptBytes };
}
