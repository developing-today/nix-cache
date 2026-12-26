// Unit tests for the retention/LRU planner (src/eviction.ts).
// Run: npm test   (node --experimental-strip-types --test test/)
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  planEvictions,
  DEFAULT_POLICY,
  type ArtifactRow,
} from "../src/eviction.ts";

const DAY = 86400;
const NOW = 1_800_000_000;
const row = (hash: string, ageDays: number, fileSize = 100): ArtifactRow => ({
  hash,
  url: `nar/${hash}.nar.xz`,
  fileSize,
  createdAt: NOW - ageDays * DAY,
});

test("age: artifacts older than maxAgeDays are evicted, newer kept", () => {
  const { evict, keptBytes } = planEvictions(
    [row("new", 10), row("old", 200), row("edge", 90)],
    NOW,
    { ...DEFAULT_POLICY, maxAgeDays: 90 },
  );
  assert.deepEqual(
    evict.map((r) => r.hash),
    ["old"],
  );
  assert.equal(keptBytes, 200);
});

test("size cap: oldest kept artifacts are evicted first until under cap", () => {
  const rows = [row("a", 30), row("b", 20), row("c", 10)]; // 100 B each
  const { evict, keptBytes } = planEvictions(rows, NOW, {
    maxAgeDays: 365,
    maxTotalBytes: 150,
    maxEvictionsPerRun: 500,
  });
  assert.deepEqual(
    evict.map((r) => r.hash),
    ["a", "b"],
  );
  assert.equal(keptBytes, 100);
});

test("size cap disabled at 0: nothing size-evicted", () => {
  const { evict } = planEvictions([row("a", 1, 10_000)], NOW, DEFAULT_POLICY);
  assert.equal(evict.length, 0);
});

test("per-run cap bounds the eviction list, oldest first", () => {
  const rows = [row("a", 300), row("b", 200), row("c", 100)];
  const { evict } = planEvictions(rows, NOW, {
    ...DEFAULT_POLICY,
    maxEvictionsPerRun: 2,
  });
  assert.deepEqual(
    evict.map((r) => r.hash),
    ["a", "b"],
  );
});
