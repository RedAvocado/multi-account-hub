# Workers

Headless access to the hub for automation: batch jobs, agents, servers. A
worker is not a member. It has no sign-in, no computer setup and no place on
the website or its leaderboard. It has one thing: an API key.

```
 worker (hubw_ key)                 your automation (hubwadm_ admin key)
        │                                        │
        │  /v1/responses, /v1/messages, ...      │  /workers/v1/keys
        ▼                                        ▼
   gateway ── swaps the worker key for the private pool key
        │
   CLIProxyAPI + key router ── "workers" pool: the team's shared accounts
```

- **Worker keys** (`hubw_...`) call models. Create as many as you like, one per
  worker, and switch any one off without touching the rest.
- **Admin keys** (`hubwadm_...`) create, disable, enable and delete worker
  keys over an HTTP API. They cannot call models.
- **The pool.** Every worker key routes through one identity named `workers`,
  which uses the accounts the team shares. Personal accounts are never part of
  it. Its routing key stays on the hub in `worker-data/pool.key`.

The hub stores only hashes of worker and admin keys. Each key is shown once,
when it is created.

## Set up

Run these once on the hub, from the hub directory:

```bash
node workers/hub-workers.cjs init                 # create the worker pool
node workers/hub-workers.cjs admin-key create ops # prints an admin key, once
```

`init` adds the pool to the proxy and the router, on the team's current shared
accounts. Restart the gateway once after upgrading so it serves the worker
routes; after that, new keys and changes apply to the next request with no
restart.

## Issue and manage keys over the API

Send the admin key as a bearer token to the hub address.

```bash
HUB=https://hub.example.com

# Create a key. The response is the only time the key is shown.
curl -s $HUB/workers/v1/keys -H "Authorization: Bearer $HUB_WORKER_ADMIN_KEY" \
  -H 'Content-Type: application/json' -d '{"name": "nightly-batch"}'
# {"key":"hubw_...","worker":{"id":"wkr_3f9c...","name":"nightly-batch","status":"active",...}}

curl -s $HUB/workers/v1/keys -H "Authorization: Bearer $HUB_WORKER_ADMIN_KEY"                             # list
curl -s -X POST   $HUB/workers/v1/keys/wkr_3f9c.../disable -H "Authorization: Bearer $HUB_WORKER_ADMIN_KEY"
curl -s -X POST   $HUB/workers/v1/keys/wkr_3f9c.../enable  -H "Authorization: Bearer $HUB_WORKER_ADMIN_KEY"
curl -s -X DELETE $HUB/workers/v1/keys/wkr_3f9c...         -H "Authorization: Bearer $HUB_WORKER_ADMIN_KEY"
```

| Request | What it does |
| --- | --- |
| `GET /workers/v1/keys` | List every worker key. |
| `POST /workers/v1/keys` | Create one. Body: `name` (required), and optionally `expiresInSeconds` or `expiresAt` (an ISO time). Returns `key` and `worker`. |
| `GET /workers/v1/keys/{id}` | Read one. |
| `POST /workers/v1/keys/{id}/disable` | Switch it off. Its next request is refused, and its open WebSocket sessions end within seconds. A response already streaming may finish. |
| `POST /workers/v1/keys/{id}/enable` | Switch it back on. |
| `DELETE /workers/v1/keys/{id}` | Remove it for good. |

A `worker` has `id`, `name`, `status` (`active`, `disabled` or `expired`),
`enabled`, `createdAt`, `createdBy` (the admin key's id, or `hub-terminal`),
`expiresAt`, `disabledAt`, `lastUsedAt`, `lastIp`, and `usage`: request counts
and traffic for the trailing 10 minutes, 24 hours and week. Errors are
`{"error": "..."}` with a 4xx or 5xx status. A missing or wrong admin key gets
`401`.

## Use a worker key

A worker key works wherever a computer key does, on the same endpoints:
`/v1/models`, `/v1/responses` (HTTP and WebSocket), `/v1/messages`,
`/v1/messages/count_tokens`, and the Gemini routes under `/v1beta/models/`.

```bash
curl -s $HUB/v1/responses -H "Authorization: Bearer $HUB_WORKER_KEY" \
  -H 'Content-Type: application/json' -H 'Session-Id: job-42' \
  -d '{"model": "MODEL", "input": "Hello"}'
```

- OpenAI clients: set the base URL to `$HUB/v1` and the API key to the worker
  key.
- Anthropic clients: set the base URL to `$HUB` and the API key to the worker
  key. Worker keys are accepted as `x-api-key` as well as a bearer token.
- Gemini clients: send the key as `x-goog-api-key`.

Send a `Session-Id` header that stays the same for one job. The router keeps a
session on one account, which keeps its prompt cache warm, and spreads
different sessions across the pool.

Worker keys cannot read usage, redeem resets, pause accounts or reach the
admin API. The hub holds up to 1000 worker keys, and all workers together may
use at most half of the gateway's concurrent requests, so automation cannot
crowd members out.

## From the hub terminal

Everything the API does, plus the two things it cannot: the pool and admin
keys.

```bash
node workers/hub-workers.cjs status                       # pool health, its accounts, key counts
node workers/hub-workers.cjs sync-accounts                # put the pool back on the team's shared accounts
node workers/hub-workers.cjs admin-key list
node workers/hub-workers.cjs admin-key revoke wka_...
node workers/hub-workers.cjs create "nightly batch" --expires-in 30d
node workers/hub-workers.cjs list [--json]
node workers/hub-workers.cjs disable wkr_...
node workers/hub-workers.cjs enable wkr_...
node workers/hub-workers.cjs delete wkr_...
```

## Which accounts workers use

The pool follows the team. Sharing an account with the team adds it to the
pool, and making it personal again removes it. While **Keep everyone on the
same accounts** is on, saving that list updates the pool too. Editing one
member's accounts does not change the pool; run `sync-accounts` to reset it.
`status` lists what the pool holds now. A pool with no accounts refuses every
worker request.

Workers share the same provider quota as the members who use those accounts,
and the README's warning about provider terms applies to worker traffic too.

## What is stored

Everything lives in `worker-data/`, private to the hub user and outside git:

| Path | Contents |
| --- | --- |
| `pool.key` | The pool's routing key. Never leaves the hub. |
| `keys/` | One record per worker key, named by the key's hash. |
| `admin-keys/` | One record per admin key, named by the key's hash. |
| `last-seen/` | When and from where each key was last used. |
| `usage.json` | Worker request counts for the past week, saved every few seconds. No prompts or responses. |

To switch every worker off at once, move `worker-data/pool.key` out of that
folder. Members are unaffected. Put the file back to switch workers on again.

## Tests

```bash
node --test workers/*.test.cjs
python3 tests/workers_integration.py   # real proxy and router; needs the build
```
