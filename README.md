# nix-cache

A Nix binary cache running on Cloudflare. Push with `nix copy --to`, pull
with the cache as a substituter. Built for content-addressed derivations,
where the output store path is derived from content — so any machine that
builds the same derivation gets the identical path, which is what makes a
shared cache correct.

## Architecture

Each Cloudflare primitive does the job it's best at:

| Primitive          | Role                                                                                                |
| ------------------ | --------------------------------------------------------------------------------------------------- |
| Workers            | Front door: auth, routing, the binary-cache HTTP protocol. Stateless.                               |
| R2                 | The bytes: NAR files. Cheap, zero egress fees.                                                      |
| Cache API (via R2) | Hot NARs served without re-reading storage.                                                         |
| KV                 | Hot index: `<hash>.narinfo` bodies, millisecond global reads.                                       |
| D1                 | System of record: every artifact's metadata, queryable with SQL.                                    |
| Queues             | Async indexing: PUT returns fast, a consumer verifies the NAR landed and upserts D1 (with retries). |
| Cron               | Daily consistency sweep: drops narinfo entries whose NAR is gone.                                   |

Deliberately no Durable Objects: the cache protocol's PUTs are atomic and
idempotent, and the queue already gives us verified, retried indexing. A DO
per store path would add a coordination hop with no payoff. (Where a DO
_would_ fit: a live websocket feed of cache activity.)

## Protocol

```
GET  /nix-cache-info                  cache metadata (StoreDir, WantMassQuery, Priority)
GET  /<hash>.narinfo                   narinfo (KV, D1 fallback re-warms KV)
GET  /nar/<file>                      NAR bytes (R2, streamed)
PUT  /upload/<secret>/<hash>.narinfo  authenticated upload
PUT  /upload/<secret>/nar/<file>      authenticated upload
```

Uploads carry the secret as a URL path segment because `nix copy --to`
can't send custom headers — the path prefix is part of the store URL, so
nix PUTs to it naturally. Reads use the bare root URL (public).

## Setup

```bash
npm install
cf r2 buckets create --name nix-cache-nars
cf kv namespaces create --title INDEX
cf d1 create --name nix-cache-db
cf queues create --queue-name nix-cache-indexing
# put the returned KV id / D1 database_id into BOTH cloudflare.config.ts
# (what `cf build` deploys) and wrangler.toml (what scripts/cf_deploy.py checks
# against, and where the schema command's database_id comes from); keep the
# two in sync
npm run schema
cf workers secrets update UPLOAD_SECRET --worker nix-cache --text "$(openssl rand -hex 16)"
```

Note: the `schema` script strips full-line `--` comments from schema.sql
before passing it to `cf d1 query --sql` — cf's argument parser rejects a
SQL value containing full-line comments, and cf has no `--file` input
(wrangler's `d1 execute --file` handled both). Inline trailing comments
are fine.

## Deployment workflow

Production Worker changes use `.github/workflows/deploy.yml` on `main`. Configure
a protected GitHub environment named `nix-cache-production`, restrict it to the
`main` branch, and require an approver for deployments. Add the account ID as the
environment variable `CLOUDFLARE_ACCOUNT_ID` and a dedicated Cloudflare API
token as the environment secret `CLOUDFLARE_API_TOKEN`; do not store either as a
repository-level secret. Scope the token to the account that owns this cache and
grant only Workers Scripts Read, Workers Scripts Write, and Queues Read. The
workflow uses the token only in Cloudflare API/CLI steps. Never use a global API
key or a token shared with other workflows.

The workflow is manual:

1. Choose **upload** to build and upload an inactive Workers version. The run
   checks the current `workers.dev` route, Cron trigger, Queue consumer, active
   version bindings, and runtime compatibility settings against this repository.
   Any mismatch stops the run. It stores a receipt artifact tied to that exact
   successful upload run and records the currently serving deployment.
2. After review, choose **activate** and provide the upload workflow run ID.
   The workflow verifies that run and its receipt, repeats the read-only
   configuration checks, and stops if the serving deployment changed since the
   upload. It then creates a Workers Version deployment for the receipted
   version at 100% and verifies read-back.

The workflow pins Node.js, GitHub Actions, and the `cf` CLI through the lockfile.
It never applies routes, Queue consumers, or Cron triggers; these settings remain
under the existing configuration and are verified without writes before
promotion. The D1 schema and resource setup remain the separate setup steps
above.

## Client config (nix.conf)

```
experimental-features = nix-command flakes ca-derivations
substituters = https://nix-cache.developing-today-llc-domains-0.workers.dev
trusted-public-keys = cache.nixos.org-1:6NCHdD59X431o0gWmi5qJeh0s9ZjeDkcQ5mmy43nxxA= nix-cache-1:x/kKZuzyQI3L0/twmOp3w2U68F2ZgM3WnH3ERYKrwf8=
```

Generate the cache keypair with `nix key generate-secret --key-name nix-cache-1`
(+ `nix key convert-secret-to-public`), sign paths before upload with
`nix store sign --key-file <secret> <path>`, then
`nix copy --to 'https://nix-cache.developing-today-llc-domains-0.workers.dev/upload/<secret>' <path>`.

## Demo

See `demo/flake.nix`: a content-addressed derivation with a 10s sleep, so a
cache hit (instant) is distinguishable from a rebuild. Verified end-to-end
2026-10-05:

1. `nix build .#demo` → built `/nix/store/0l22482...-nix-cache-ca-demo` (93s)
2. `nix store sign` + `nix copy --to 'https://…/upload/<secret>'` → narinfo +
   NAR in R2, metadata in KV + D1 (via queue)
3. `nix store delete` the output + drv locally
4. `nix build` with **only** this cache as substituter and only its key
   trusted → `copying path … from 'https://nix-cache.developing-today-llc-domains-0.workers.dev'`
   in **1.8s** — substituted, not rebuilt.
