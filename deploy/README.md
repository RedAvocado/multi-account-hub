# Deploying without downtime

New code goes into service while the hub keeps answering. Requests already in
flight finish on the old code; new requests go to the new code.

```
 launchd / systemd
        │  keeps running
        ▼
 hub-supervisor.cjs gateway        owns the port, serves nothing itself
        │
        ├── worker (new code)      takes every new connection
        └── worker (old code)      finishes its requests, then exits
```

| File | What it does |
| --- | --- |
| `hub-supervisor.cjs` | Runs one service (`gateway`, `portal` or `monitor`) as a worker. On `SIGHUP` it starts a worker from the code now on disk and, once that one is listening, retires the old one. If the new worker fails to start, the old one keeps serving. |
| `graceful.cjs` | What a retired worker does: stop accepting connections, finish open requests, tell clients to reconnect, close WebSocket sessions once they are idle, exit. |
| `hub-deploy.cjs` | `reload` checks the code in this folder and signals the supervisors. `update` follows a Git branch. `status` shows what is running. |

## What happens to traffic

- **Requests and streams** already running finish on the old worker, up to two
  hours (`HUB_DRAIN_DEADLINE_MS`).
- **WebSocket sessions** stay on the old worker while they are active. One that
  has been silent for five minutes (`HUB_DRAIN_IDLE_MS`) is between turns and
  is closed, so its client reconnects to the new worker.
- **The monitor** does background work and must never run twice, so it is
  stopped and then started. No traffic depends on it.
- **The website**: a sign-in or account connection that is halfway through at
  the moment of a deploy has to be started again. Signed-in sessions, computer
  keys and worker keys are untouched: they live on disk, not in the process.

Two things still need a full restart, which does interrupt traffic for a
second: a change to `hub-supervisor.cjs` itself, and a new proxy or router
binary (see below).

## After changing code here

```bash
node deploy/hub-deploy.cjs reload            # all three services
node deploy/hub-deploy.cjs reload gateway    # or just one
node deploy/hub-deploy.cjs status
```

`reload` first checks that every file parses, every module loads, and a
gateway started from this folder on a spare port answers correctly. Only then
does it signal the supervisors. Restarting a service with `launchctl kickstart
-k` or `systemctl restart` still works, but drops whatever is in flight.

## A hub that follows a branch

A hub can keep itself on a Git branch. Run `update` from a timer:

```bash
node deploy/hub-deploy.cjs update
```

Each run fetches the branch. If it moved, the new commit is exported to a
scratch folder and checked there before anything in the hub's folder changes.
A commit that passes is fast-forwarded and reloaded. One that fails its checks
is left alone and not tried again until the branch moves. If a service does
not come up on the new code, the folder is reset to the previous commit and
reloaded. `update` only ever moves forward along the branch, and refuses if
tracked files in the folder were edited by hand.

`HUB_DEPLOY_REMOTE` and `HUB_DEPLOY_BRANCH` choose what to follow (`origin`
and `main` by default). Results are kept in `deploy.log` and `run/deploy.json`.

Some updates require additional steps after a Git update.

- **`upstream/` or `scripts/build-upstream.py`**: the proxy and router are
  compiled. Run `python3 scripts/build-upstream.py`, install the artifacts,
  and restart the proxy at a quiet moment.
- **`rust/`** contains source. Rebuild the [native helpers](../rust/README.md)
  on the target platform and deploy each module with its matching marker.
- **`hub-supervisor.cjs`**: takes effect the next time the services restart.

### Trusting what you pull

Whoever can push to the branch can run code on the hub. To accept only commits
signed by keys you choose, put an SSH allowed-signers file at
`deploy-allowed-signers` in the hub folder:

```
you@example.com ssh-ed25519 AAAA...
```

Then every new tip commit must carry a valid signature from one of those keys
or it is refused. Sign commits with `git config commit.gpgsign true`,
`gpg.format ssh` and `user.signingkey`.

## Setting up on macOS

Use the plists in `examples/launchd/`: `gateway`, `portal` and `monitor` run
`deploy/hub-supervisor.cjs` with the service name. Moving an existing hub over
takes one last ordinary restart of each of the three services.

## Setting up on Linux

The hub runs as systemd user units, so it starts at boot without anyone
signed in once lingering is on:

```bash
sudo loginctl enable-linger "$USER"
mkdir -p ~/.config/systemd/user
for unit in hub-proxy.service hub@.service hub-tunnel.service hub-update.service hub-update.timer hub-catalog-sync.service hub-catalog-sync.timer; do
  sed -e "s#__NODE__#$(command -v node)#" -e "s#__CLOUDFLARED__#$(command -v cloudflared)#" \
    examples/systemd/$unit.example > ~/.config/systemd/user/$unit
done
systemctl --user daemon-reload
systemctl --user enable --now hub-proxy hub@gateway hub@monitor hub-tunnel hub-update.timer hub-catalog-sync.timer
```

Add `hub@portal` for a hub with a website. Build the proxy and router on the
machine itself with `python3 scripts/build-upstream.py`. Install the router
plugin as `plugins/key-router-vX.Y.Z.so` with a matching store version under
`plugins.configs.key-router` in the private proxy configuration.
The watchdog understands systemd user services and launchd.
The catalog timer runs `update-clis.py` every 30 minutes. Linux uses Node
and npm in `~/.local/hub-tools/node/bin` and Claude Code at
`~/.local/bin/claude`.

For a dedicated host, see the optional [primary watcher](failover/README.md)
and [resource profile](priority/README.md). The
[retry drop-in](../examples/systemd/always-retry.conf.example) disables the
systemd start limit for one unit. Use it only for supervised services with
a restart delay and monitoring. A persistent startup error can otherwise
cause indefinite retries.

The tunnel unit passes `--post-quantum`, so the connection from the hub to
Cloudflare only uses post-quantum key agreement.

## Tests

```bash
node --test deploy/*.test.cjs
```

They run a real gateway under the supervisor with steady traffic, an open
stream and WebSocket sessions, and deploy good and bad commits from a real
Git branch.
