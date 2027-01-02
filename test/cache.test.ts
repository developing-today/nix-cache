// Edge/negative cache tests. Oracle: fake KV/D1/R2 call counts —
// a second identical GET must be served from the Cache API with no
// further KV/D1/R2 operations, including for 404 narinfo misses.
import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.ts";

function fakeEnv() {
  const calls = { kvGet: 0, d1: 0, r2Get: 0, r2Head: 0 };
  const kv = new Map<string, string>();
  const env = {
    INDEX: {
      async get(k: string) {
        calls.kvGet++;
        return kv.get(k) ?? null;
      },
      async put(k: string, v: string) {
        kv.set(k, v);
      },
    },
    DB: {
      prepare() {
        return {
          bind() {
            return {
              async first() {
                calls.d1++;
                return null;
              },
            };
          },
        };
      },
    },
    NARS: {
      async get() {
        calls.r2Get++;
        return null;
      },
      async head() {
        calls.r2Head++;
        return null;
      },
    },
    INDEX_QUEUE: { async send() {} },
    UPLOAD_SECRET: "s",
  };
  return { env: env as never, calls, kv };
}

function fakeCaches() {
  const store = new Map<string, Response>();
  (globalThis as Record<string, unknown>).caches = {
    default: {
      async match(req: Request) {
        const hit = store.get(req.url);
        return hit?.clone();
      },
      async put(req: Request, res: Response) {
        store.set(req.url, res);
      },
      async delete(req: Request) {
        return store.delete(req.url);
      },
    },
  };
  return store;
}

const HASH = "a".repeat(32);

test("404 narinfo is negative-cached: second GET skips KV and D1", async () => {
  fakeCaches();
  const { env, calls } = fakeEnv();
  const url = `https://nix-cache.test/${HASH}.narinfo`;
  const first = await worker.fetch(new Request(url), env);
  assert.equal(first.status, 404);
  assert.match(first.headers.get("cache-control") ?? "", /s-maxage=60/);
  const second = await worker.fetch(new Request(url), env);
  assert.equal(second.status, 404);
  assert.equal(calls.kvGet, 1);
  assert.equal(calls.d1, 1);
});

test("200 narinfo is edge-cached with s-maxage", async () => {
  fakeCaches();
  const { env, calls, kv } = fakeEnv();
  kv.set(`ni:${HASH}`, "StorePath: /nix/store/x\nURL: nar/x.nar\n");
  const url = `https://nix-cache.test/${HASH}.narinfo`;
  const first = await worker.fetch(new Request(url), env);
  assert.equal(first.status, 200);
  assert.match(first.headers.get("cache-control") ?? "", /s-maxage=3600/);
  const second = await worker.fetch(new Request(url), env);
  assert.equal(
    await second.text(),
    "StorePath: /nix/store/x\nURL: nar/x.nar\n",
  );
  assert.equal(calls.kvGet, 1);
});

test("HEAD nar uses R2 head, never get", async () => {
  fakeCaches();
  const { env, calls } = fakeEnv();
  const res = await worker.fetch(
    new Request("https://nix-cache.test/nar/x.nar", { method: "HEAD" }),
    env,
  );
  assert.equal(res.status, 404);
  assert.equal(calls.r2Head, 1);
  assert.equal(calls.r2Get, 0);
});
