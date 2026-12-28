# Linux primary watcher

[primary.py](primary.py) is the primary half of a two-host deployment. It
checks the local management API, gateway and tunnel readiness every seven
seconds. A standalone hub needs no watcher. Before using it, provision and
test a separate standby that can serve the same pool of shared accounts.
The offline tests cannot establish that a standby can accept real traffic.

The watcher expects the standard hub directory, loopback ports 8317 and
18317, systemd user units and /usr/bin/lsof. Install the script as the hub
owner in a private directory at ~/.local/share/hub-ha, separate from the Git
checkout. The [example unit](../../examples/systemd/hub-ha-primary.service.example)
starts the watcher. Keep all state in that directory private. The snapshot
includes access digests, member counts and health flags. Exclude it from
source control, logs and public endpoints.

Only grant a verified standby access to the restricted export command. The
pull operation returns the snapshot. A standby-live acknowledgment renews
a 35-second readiness signal. Only a fresh signal combined with a failed
health check or a recent manual request can park the primary tunnel.
The watcher rechecks the signal before stopping the tunnel. If a stop fails,
it retries while the conditions still hold. During recovery it keeps the
parked marker until systemd reports an active unit and the edge has a ready
connection. It leaves independently stopped tunnels alone.

Run the synthetic drills with `python3 -IB deploy/failover/drill.py`. They
replace the control operations with fixtures and prohibit network connections
and subprocesses.
