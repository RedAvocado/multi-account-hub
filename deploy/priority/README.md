# Optional Linux resource priorities

This profile targets a dedicated systemd user manager with UID and GID
1000, cgroup v2, CPU delegation, recursive memory protection and an active
[primary watcher](../failover/README.md). It checks unit paths and existing
settings before making changes. The profile deliberately ships without a
hostname. Set HOST only in a private, reviewed copy for the intended machine.

| Scope | CPU weight | MemoryLow |
| --- | ---: | ---: |
| User manager | 200 | 2 GiB |
| Application slice | unchanged | 2 GiB |
| Hub slice | 300 | 640 MiB |
| Gateway within the hub slice | 400 | 576 MiB |
| Proxy | 300 | 1280 MiB |
| Tunnel | 200 | 96 MiB |
| Primary watcher | 150 | 32 MiB |

The ancestor slices pass down the same 2 GiB budget. CPU weights affect
sibling groups under contention. MemoryLow gives best-effort protection
during reclaim. These settings also affect other services under the same
user manager. No process needs to restart.

Run `python3 -B deploy/priority/test_priority.py` as an ordinary user for
the offline tests. The operations script requires root and a trusted source
copy. Use `plan` to inspect the effective settings. Only `apply` and
`rollback` change settings. The profile records the original deployment
state, checks service identities, verifies kernel values and refuses
rollback if it detects conflicting changes. Use `check` after installation.
The hub updater never runs this script.
