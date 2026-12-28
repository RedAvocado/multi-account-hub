#!/usr/bin/env python3
"""Explain a hub outage: line up every diagnostic source minute by minute.

    python3 scripts/hub-diagnose.py --incident          # the latest watchdog incident
    python3 scripts/hub-diagnose.py --incident 2        # the one before that
    python3 scripts/hub-diagnose.py --since 16:00 --until 16:20
    python3 scripts/hub-diagnose.py --since=-30m        # the last half hour

Sources (all local, none hold keys or request bodies):
  diagnostics/watchdog-*.jsonl   one line a minute: each check's result, timing
                                 and reason; tunnel edge connections; host load,
                                 memory and swap; hub process CPU and memory; on
                                 failure, local TCP connection states and the
                                 busiest processes on the Mac
  diagnostics/gateway-*.jsonl    every 15 s: gateway event-loop delay, in-flight
                                 requests, open sockets, proxy connect time and
                                 request outcomes; one line per failed request
  ~/.cli-proxy-api/logs/main.log the proxy's own log (status, latency, upstream
                                 and account errors)
  diagnostics/cloudflared.log    tunnel connection drops and reconnects
  watchdog-cron.log              incidents, failing checks with reasons, service
                                 restarts (with launchd's exit reason)

Times are shown in local time.
"""

import argparse
import collections
import datetime
import json
from pathlib import Path
import re
import sys

STATE = Path.home() / ".local/share/cliproxy-hub"
PROXY_LOG_DIR = Path.home() / ".cli-proxy-api/logs"
LOCAL = datetime.datetime.now().astimezone().tzinfo
NAMES = {
    "proxy-management": "proxy mgmt", "proxy-models": "proxy API", "portal-local": "portal",
    "gateway-local": "gateway site", "gateway-api": "gateway API", "public-portal": "public site",
    "public-api": "public API", "discord-config": "discord config",
}


def parse_when(text, now):
    text = text.strip()
    match = re.fullmatch(r"-(\d+)([mhd])", text)
    if match:
        unit = {"m": "minutes", "h": "hours", "d": "days"}[match.group(2)]
        return now - datetime.timedelta(**{unit: int(match.group(1))})
    for layout in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M", "%Y-%m-%dT%H:%M"):
        try:
            return datetime.datetime.strptime(text, layout).replace(tzinfo=LOCAL)
        except ValueError:
            pass
    for layout in ("%H:%M:%S", "%H:%M"):
        try:
            clock = datetime.datetime.strptime(text, layout).time()
            moment = datetime.datetime.combine(now.date(), clock, LOCAL)
            return moment - datetime.timedelta(days=1) if moment > now else moment
        except ValueError:
            pass
    raise SystemExit(f"Cannot read the time {text!r}; use HH:MM, 'YYYY-MM-DD HH:MM' or --since=-30m.")


def iso(text):
    try:
        return datetime.datetime.fromisoformat(text.replace("Z", "+00:00"))
    except (ValueError, AttributeError):
        return None


def incidents(state):
    """Problem/recovered pairs from the watchdog's cron log, newest last."""
    found, start = [], None
    try:
        lines = (state / "watchdog-cron.log").read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return found
    for line in lines:
        stamp, _, message = line.partition(" ")
        moment = iso(stamp)
        if not moment:
            continue
        if message.startswith("Availability problem") and start is None:
            start = moment
        elif message.startswith("Availability recovered") and start is not None:
            found.append((start, moment))
            start = None
    if start is not None:
        found.append((start, None))
    return found


def read_jsonl(folder, prefix, since, until):
    rows = []
    day = since.astimezone(datetime.timezone.utc).date()
    last = until.astimezone(datetime.timezone.utc).date()
    while day <= last:
        try:
            with open(folder / f"{prefix}-{day.isoformat()}.jsonl", encoding="utf-8") as file:
                for line in file:
                    try:
                        row = json.loads(line)
                    except ValueError:
                        continue
                    moment = iso(row.get("t"))
                    if moment and since <= moment <= until:
                        row["_t"] = moment
                        rows.append(row)
        except OSError:
            pass
        day += datetime.timedelta(days=1)
    return rows


PROXY_LINE = re.compile(r"^\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\] \[[^\]]*\] \[(\w+)\s*\] \[[^\]]*\] (.*)$")


def proxy_log(since, until):
    """Per-minute request outcomes and the most common warnings from the proxy log."""
    minutes = collections.defaultdict(lambda: collections.Counter())
    messages = collections.Counter()
    files = sorted(PROXY_LOG_DIR.glob("main*.log"), key=lambda path: path.stat().st_mtime) if PROXY_LOG_DIR.is_dir() else []
    for path in files:
        try:
            if datetime.datetime.fromtimestamp(path.stat().st_mtime, LOCAL) < since:
                continue
            with open(path, encoding="utf-8", errors="replace") as file:
                for line in file:
                    match = PROXY_LINE.match(line)
                    if not match:
                        continue
                    moment = datetime.datetime.strptime(match.group(1), "%Y-%m-%d %H:%M:%S").replace(tzinfo=LOCAL)
                    if not since <= moment <= until:
                        continue
                    level, text = match.group(2), match.group(3)
                    bucket = minutes[moment.replace(second=0)]
                    status = re.match(r"(\d{3}) \|", text)
                    if status and "gin_logger" in line:
                        bucket["requests"] += 1
                        if status.group(1)[0] == "5":
                            bucket["5xx"] += 1
                    if level in ("warn", "warning", "error", "fatal", "panic"):
                        bucket[level] += 1
                        messages[normalize(text)] += 1
        except OSError:
            continue
    return minutes, messages


def normalize(text):
    text = re.sub(r"[0-9a-f]{8}-[0-9a-f-]{27,}", "<id>", text)
    text = re.sub(r"auth_file=\S+", "auth_file=<account>", text)
    text = re.sub(r"\b\d+(\.\d+)?(ms|s|µs)\b", "<t>", text)
    text = re.sub(r"\b\d{2,}\b", "<n>", text)
    return text[:170]


def cron_lines(state, since, until):
    rows = []
    try:
        for line in (state / "watchdog-cron.log").read_text(encoding="utf-8", errors="replace").splitlines():
            moment = iso(line.partition(" ")[0])
            if moment and since <= moment <= until:
                rows.append((moment, line.partition(" ")[2]))
    except OSError:
        pass
    return rows


def tunnel_log(state, since, until):
    """Warnings and errors from cloudflared (connection drops, edge reconnects)."""
    rows = []
    try:
        with open(state / "diagnostics" / "cloudflared.log", encoding="utf-8", errors="replace") as file:
            for line in file:
                match = re.match(r"^(\S+Z) (WRN|ERR|INF) (.*)$", line.strip())
                if not match or (match.group(2) == "INF" and not re.search(r"Registered tunnel connection|Unregistered|Retrying|Lost connection", match.group(3))):
                    continue
                moment = iso(match.group(1))
                if moment and since <= moment <= until:
                    rows.append((moment, f"{match.group(2)} {match.group(3)[:200]}"))
    except OSError:
        pass
    return rows


def local(moment):
    return moment.astimezone(LOCAL)


def watchdog_summary(row):
    failing = [f"{NAMES.get(name, name)}: {describe(record)}" for name, record in row.get("checks", {}).items()
               if not record.get("ok") and not name.startswith("service-")]
    services = [f"{name[8:]} {record.get('state')}" for name, record in row.get("checks", {}).items()
                if name.startswith("service-") and not record.get("ok")]
    parts = ["FAIL " + "; ".join(failing + services)] if failing or services else ["checks ok"]
    public = row.get("checks", {}).get("public-api", {})
    if public.get("ms") is not None:
        parts.append(f"public {public['ms']}ms")
    tunnel = row.get("tunnel") or {}
    if tunnel:
        parts.append(f"tunnel {tunnel.get('connections', '?')} conns" if tunnel.get("ready") is not None else "tunnel ?")
    host = row.get("host") or {}
    if host.get("load"):
        parts.append(f"load {host['load'][0]}")
    if host.get("memFreePct") is not None:
        parts.append(f"mem free {host['memFreePct']}%")
    proxy = (row.get("processes") or {}).get("proxy")
    if proxy:
        parts.append(f"proxy {proxy['cpu']:.0f}% cpu {proxy['rssMB']}MB")
    gateway = (row.get("processes") or {}).get("gateway-worker")
    if gateway:
        parts.append(f"gateway {gateway['cpu']:.0f}% cpu")
    return " | ".join(parts)


def describe(record):
    error = record.get("error")
    if error == "status":
        return f"HTTP {record.get('status')}"
    if error == "timeout":
        return "timeout"
    return error or "failed"


def gateway_minute(samples):
    total = collections.Counter()
    failures = collections.Counter()
    loop_max = loop_p99 = 0
    backend = []
    inflight = sockets = 0
    for sample in samples:
        for key in ("requests", "ok", "s5xx", "s429", "failed", "clientClosed"):
            total[key] += sample.get(key, 0) or 0
        failures.update(sample.get("failures") or {})
        loop = sample.get("loopMs") or {}
        loop_max, loop_p99 = max(loop_max, loop.get("max", 0)), max(loop_p99, loop.get("p99", 0))
        if sample.get("backend"):
            backend.append(sample["backend"])
        inflight = max(inflight, sample.get("inflight", 0) or 0)
        sockets = max(sockets, sample.get("sockets", 0) or 0)
    parts = [f"req {total['requests']} ok {total['ok']} 5xx {total['s5xx']} failed {total['failed']}"]
    if total["s429"]:
        parts.append(f"429 {total['s429']}")
    parts.append(f"inflight {inflight} sockets {sockets}")
    parts.append(f"loop p99 {loop_p99}ms max {loop_max}ms")
    errors = [item["error"] for item in backend if item.get("error")]
    if errors:
        parts.append("proxy connect " + ",".join(sorted(set(errors))))
    elif backend:
        parts.append(f"proxy connect {max(item.get('ms', 0) for item in backend)}ms")
    if failures:
        parts.append("why: " + ", ".join(f"{kind}×{count}" for kind, count in failures.most_common(4)))
    return " | ".join(parts), total, failures, loop_max, errors


def verdict(watchdog_rows, gateway_rows, proxy_minutes, cron):
    """Point at the most likely layer; the timeline above is the evidence."""
    hints = []
    local_fail = public_fail = proxy_fail = 0
    tunnel_lost = False
    loads = []
    for row in watchdog_rows:
        checks = row.get("checks", {})
        bad = {name for name, record in checks.items() if not record.get("ok")}
        if bad & {"proxy-management", "proxy-models"}:
            proxy_fail += 1
        if bad & {"gateway-api", "gateway-local", "portal-local"}:
            local_fail += 1
        if bad & {"public-api", "public-portal"} and not bad & {"gateway-api", "gateway-local"}:
            public_fail += 1
        tunnel = row.get("tunnel") or {}
        if tunnel.get("ready") is False or tunnel.get("connections") == 0:
            tunnel_lost = True
        if (row.get("host") or {}).get("load"):
            loads.append(row["host"]["load"][0])
    samples = [row for row in gateway_rows if row.get("type") == "sample"]
    loop_max = max([(row.get("loopMs") or {}).get("max", 0) for row in samples] or [0])
    backend_errors = sum(1 for row in samples if (row.get("backend") or {}).get("error"))
    failures = collections.Counter()
    for row in samples:
        failures.update(row.get("failures") or {})
    restarts = [text for _, text in cron if "restarted" in text or "Start requested" in text]
    if restarts:
        hints.append("A hub service restarted or was started: " + "; ".join(restarts[:3]))
    if public_fail and not local_fail and not proxy_fail:
        hints.append("Only the public address failed while everything local answered: the Cloudflare tunnel or the "
                     "internet connection" + (" (the tunnel lost its edge connections)" if tunnel_lost else "") + ".")
    if proxy_fail or backend_errors:
        hints.append(f"The proxy itself was unreachable or failing ({proxy_fail} watchdog minutes, "
                     f"{backend_errors} failed gateway→proxy connects).")
    if loop_max >= 1000:
        hints.append(f"The gateway's event loop stalled for up to {loop_max / 1000:.1f}s, so it could not answer anything meanwhile.")
    if local_fail and not proxy_fail and loop_max < 1000:
        hints.append("Local gateway/portal checks failed while the proxy answered.")
    upstream = sum(count for kind, count in failures.items() if kind.startswith("http_5"))
    connect = sum(count for kind, count in failures.items() if kind.startswith(("upstream_error", "upstream_aborted")))
    if connect:
        hints.append(f"{connect} requests lost their connection to the proxy ({', '.join(k for k in failures if k.startswith('upstream'))}).")
    if upstream and not (proxy_fail or local_fail or public_fail):
        hints.append(f"Requests failed with proxy 5xx answers ({upstream}) while the hub stayed reachable: usually provider "
                     "accounts in cooldown or upstream provider errors (see the proxy messages above).")
    proxy_requests = sum(counts["requests"] for counts in proxy_minutes.values())
    proxy_5xx = sum(counts["5xx"] for counts in proxy_minutes.values())
    if proxy_requests and proxy_5xx / proxy_requests >= 0.05 and not (proxy_fail or local_fail or public_fail):
        hints.append(f"The hub was reachable, but {proxy_5xx} of {proxy_requests} proxy requests ended in 5xx: provider "
                     "side (accounts in cooldown, rate limits or provider errors; see the proxy messages above).")
    if loads and max(loads) >= 30:
        hints.append(f"The Mac was heavily loaded (load average up to {max(loads)}).")
    if not watchdog_rows and not samples:
        hints.append("No diagnostics were recorded for this window (they start on 12 Dec 2026).")
    return hints or ["Nothing abnormal stood out in the recorded diagnostics."]


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--incident", nargs="?", const=1, type=int, help="Nth most recent watchdog incident (default 1)")
    parser.add_argument("--since")
    parser.add_argument("--until")
    parser.add_argument("--state", default=str(STATE), help=argparse.SUPPRESS)
    args = parser.parse_args()
    state = Path(args.state)
    now = datetime.datetime.now(LOCAL)
    if args.incident:
        found = incidents(state)
        if len(found) < args.incident:
            raise SystemExit("No such incident in watchdog-cron.log.")
        start, end = found[-args.incident]
        since = start - datetime.timedelta(minutes=10)
        until = (end or now) + datetime.timedelta(minutes=5)
        print(f"Incident: {local(start):%Y-%m-%d %H:%M} → " + (f"{local(end):%H:%M}" if end else "ongoing"))
    else:
        since = parse_when(args.since, now) if args.since else now - datetime.timedelta(minutes=30)
        until = parse_when(args.until, now) if args.until else now
    print(f"Window: {local(since):%Y-%m-%d %H:%M} → {local(until):%Y-%m-%d %H:%M} ({LOCAL})\n")

    folder = state / "diagnostics"
    watchdog_rows = read_jsonl(folder, "watchdog", since, until)
    gateway_rows = read_jsonl(folder, "gateway", since, until)
    proxy_minutes, proxy_messages = proxy_log(since, until)
    cron = cron_lines(state, since, until)

    timeline = collections.defaultdict(list)
    for row in watchdog_rows:
        timeline[local(row["_t"]).replace(second=0, microsecond=0)].append(("watchdog", watchdog_summary(row)))
    by_minute = collections.defaultdict(list)
    for row in gateway_rows:
        if row.get("type") == "sample":
            by_minute[local(row["_t"]).replace(second=0, microsecond=0)].append(row)
    for minute, samples in by_minute.items():
        timeline[minute].append(("gateway", gateway_minute(samples)[0]))
    for minute, counts in proxy_minutes.items():
        if counts:
            text = f"req {counts['requests']} 5xx {counts['5xx']} warn {counts['warn'] + counts['warning']} error {counts['error']}"
            if counts["fatal"] or counts["panic"]:
                text += f" FATAL {counts['fatal'] + counts['panic']}"
            timeline[minute].append(("proxy", text))
    for moment, text in cron:
        timeline[local(moment).replace(second=0, microsecond=0)].append(("event", text))
    for moment, text in tunnel_log(state, since, until):
        timeline[local(moment).replace(second=0, microsecond=0)].append(("tunnel", text))

    if not timeline:
        print("No diagnostics recorded in this window.")
    for minute in sorted(timeline):
        for index, (source, text) in enumerate(timeline[minute]):
            stamp = f"{minute:%H:%M}" if index == 0 else "     "
            print(f"{stamp}  {source:<8} {text}")

    failures = [row for row in gateway_rows if row.get("type") == "failure"]
    if failures:
        print("\nFailed requests at the gateway:")
        kinds = collections.Counter((row.get("failure"), row.get("code"), row.get("provider")) for row in failures)
        for (kind, code, provider), count in kinds.most_common(8):
            print(f"  {count:>5}  {kind}{':' + code if code else ''}  {provider or ''}")
    if proxy_messages:
        print("\nMost common proxy warnings and errors:")
        for message, count in proxy_messages.most_common(8):
            print(f"  {count:>5}  {message}")
    print("\nLikely cause:")
    for hint in verdict(watchdog_rows, gateway_rows, proxy_minutes, cron):
        print("  - " + hint)
    return 0


if __name__ == "__main__":
    sys.exit(main())
