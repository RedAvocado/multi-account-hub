#!/usr/bin/env python3
"""Cron-driven availability monitor for the local Multi-Account Hub.

The watchdog never terminates a running service: active model streams and
provider sign-ins may be using it. launchd is asked to start only jobs that
are stopped or missing. Discord delivery is independent of the hub monitor.
"""

import concurrent.futures
import datetime
import fcntl
import hashlib
import hmac
import http.client
import json
import math
import os
from pathlib import Path
import re
import socket
import ssl
import stat
import subprocess
import sys
import tempfile
import time
import traceback
from urllib.parse import urlsplit


DIRECTORY = Path(__file__).resolve().parent
AUTH_DIR = Path.home() / ".cli-proxy-api"
# Filled in from hub.json by configure(). A hub without a website (for example
# one reached over Tailscale) has no portal or Cloudflare tunnel to watch.
HOST = "hub.example.com"
PORT = 443
URL = "https://hub.example.com/"
LABEL_PREFIX = "com.dittodub.multi-account-hub."
WEBSITE = True
SERVICES = ("proxy", "gateway", "portal", "tunnel", "monitor")
LINUX = sys.platform.startswith("linux")
# systemd user units on Linux; launchd labels on macOS.
UNITS = {"proxy": "hub-proxy.service", "gateway": "hub@gateway.service", "portal": "hub@portal.service",
         "tunnel": "hub-tunnel.service", "monitor": "hub@monitor.service"}
if LINUX:
    os.environ.setdefault("XDG_RUNTIME_DIR", f"/run/user/{os.getuid()}")
MARKER = b"Multi-Account Hub"


def configure(directory=DIRECTORY):
    global HOST, PORT, URL, LABEL_PREFIX, WEBSITE, SERVICES
    config = json.loads((directory / "hub.json").read_text())
    hub_url = urlsplit(config["hubUrl"])
    if hub_url.scheme != "https" or not hub_url.hostname or hub_url.path not in ("", "/"):
        raise ValueError("hub.json hubUrl must be an https origin")
    prefix = config.get("launchdLabelPrefix", LABEL_PREFIX)
    if not isinstance(prefix, str) or not re.fullmatch(r"[A-Za-z0-9.-]+", prefix):
        raise ValueError("hub.json launchdLabelPrefix is invalid")
    HOST, PORT = hub_url.hostname, hub_url.port or 443
    URL = config["hubUrl"].rstrip("/") + "/"
    LABEL_PREFIX = prefix
    WEBSITE = isinstance(config.get("portal"), dict)
    SERVICES = ("proxy", "gateway", "portal", "tunnel", "monitor") if WEBSITE else ("proxy", "gateway", "monitor")
NAMES = {
    "service-proxy": "proxy service",
    "service-gateway": "gateway service",
    "service-portal": "portal service",
    "service-tunnel": "tunnel service",
    "service-monitor": "notification monitor",
    "proxy-management": "local proxy management",
    "proxy-models": "local authenticated proxy API",
    "portal-local": "local sign-in portal",
    "gateway-local": "local gateway and portal",
    "gateway-api": "local gateway API",
    "public-portal": "hub website",
    "public-api": "hub API",
    "discord-config": "Discord webhook configuration",
}
REMINDER_SECONDS = 12 * 60 * 60
RECOVERY_RETRY_SECONDS = 2 * 60
MAX_RETRY_SECONDS = 7 * 24 * 60 * 60
MISSED_CHECK_SECONDS = 5 * 60
PROBE_TIMEOUT = 8
# Linux only: restart a service that runs but has not answered for this long.
FROZEN_SECONDS = 3 * 60
FROZEN_RETRY_SECONDS = 10 * 60
FROZEN_CHECKS = {"proxy-management": "proxy", "gateway-api": "gateway", "portal-local": "portal"}
DIAGNOSTICS_RETENTION_DAYS = 14
# Details of the latest run, for the diagnostics record and alert text.
LAST_PROBES = {}
SERVICE_DETAILS = {}


class Probe:
    """A check result that is truthy when healthy and remembers why it was not."""
    __slots__ = ("ok", "status", "ms", "error")

    def __init__(self, ok, status=None, ms=None, error=None):
        self.ok, self.status, self.ms, self.error = bool(ok), status, ms, error

    def __bool__(self):
        return self.ok

    def as_dict(self):
        record = {"ok": self.ok}
        if self.ms is not None:
            record["ms"] = round(self.ms)
        if self.status is not None:
            record["status"] = self.status
        if self.error:
            record["error"] = self.error
        return record


def describe_failure(record):
    """Short human reason for a failed check, for alerts and the cron log."""
    error, status = record.get("error"), record.get("status")
    if error == "status":
        return f"HTTP {status}"
    if error == "marker":
        return f"HTTP {status} without the expected page"
    if error == "timeout":
        return f"no answer within {PROBE_TIMEOUT}s"
    if error == "refused":
        return "connection refused"
    if error == "reset":
        return "connection dropped"
    if error == "service":
        state = record.get("state", "not running")
        reason = record.get("lastExit")
        return state + (f", last exit: {reason}" if reason else "")
    return error or "failed"


def classify_error(error):
    if isinstance(error, (socket.timeout, TimeoutError)):
        return "timeout"
    if isinstance(error, ConnectionRefusedError):
        return "refused"
    if isinstance(error, (ConnectionResetError, BrokenPipeError, http.client.RemoteDisconnected,
                          http.client.IncompleteRead)):
        return "reset"
    if isinstance(error, ssl.SSLError):
        return "tls"
    if isinstance(error, socket.gaierror):
        return "dns"
    if isinstance(error, OSError) and error.errno:
        return "network:" + (os.strerror(error.errno) if error.errno else type(error).__name__)
    return "error:" + type(error).__name__


def log(message):
    stamp = datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds")
    print(f"{stamp} {message}", flush=True)


def load_webhook(directory):
    """Validate the existing private webhook file without exposing its value."""
    file = directory / "discord-webhook-url"
    metadata = file.lstat()
    if not stat.S_ISREG(metadata.st_mode) or metadata.st_mode & 0o077 or metadata.st_size > 4096:
        raise ValueError("invalid notification configuration")
    url = urlsplit(file.read_text(encoding="utf-8").strip())
    if (url.scheme != "https" or url.hostname != "discord.com" or url.port is not None
            or url.username or url.password or url.query or url.fragment
            or not re.fullmatch(r"/api/webhooks/\d{5,30}/[A-Za-z0-9_-]{20,256}", url.path)):
        raise ValueError("invalid notification configuration")
    return url.path


def seconds(value, default=0):
    try:
        number = float(value)
        if math.isfinite(number) and number > 0:
            return min(number, MAX_RETRY_SECONDS)
    except (TypeError, ValueError, OverflowError):
        pass
    return default


def deliver_discord(directory, content, connection_factory=http.client.HTTPSConnection):
    """Use the same webhook and mention policy as the provider monitor."""
    connection = None
    try:
        webhook_path = load_webhook(directory)
        payload = json.dumps({"content": content, "allowed_mentions": {"parse": []}}).encode("utf-8")
        connection = connection_factory("discord.com", timeout=12)
        connection.request("POST", webhook_path + "?wait=true", payload,
                           {"Content-Type": "application/json", "Content-Length": str(len(payload))})
        response = connection.getresponse()
        body = response.read(32768)
        retry = seconds(response.getheader("retry-after"))
        if not retry:
            try:
                retry = seconds(json.loads(body).get("retry_after"))
            except (ValueError, TypeError, AttributeError):
                pass
        reset = seconds(response.getheader("x-ratelimit-reset-after")) if response.getheader("x-ratelimit-remaining") == "0" else 0
        return {"status": response.status, "retry": retry, "reset": reset}
    except Exception:
        # Never log exceptions: network errors can contain the webhook URL.
        return {"status": 0, "retry": 0, "reset": 0}
    finally:
        if connection is not None:
            connection.close()


def http_check(host, port, target, expected, marker=None, headers=None, secure=False):
    connection = None
    started = time.monotonic()
    elapsed = lambda: (time.monotonic() - started) * 1000
    try:
        cls = http.client.HTTPSConnection if secure else http.client.HTTPConnection
        connection = cls(host, port=port, timeout=PROBE_TIMEOUT)
        request_headers = {"Connection": "close", "Cache-Control": "no-cache"}
        request_headers.update(headers or {})
        connection.request("GET", target, headers=request_headers)
        response = connection.getresponse()
        body = response.read(65536) if marker else b""
        if response.status != expected:
            return Probe(False, response.status, elapsed(), "status")
        if marker is not None and marker not in body:
            return Probe(False, response.status, elapsed(), "marker")
        return Probe(True, response.status, elapsed())
    except Exception as error:
        # Only the error class is kept: messages can contain private addresses.
        return Probe(False, None, elapsed(), classify_error(error))
    finally:
        if connection is not None:
            connection.close()


def proxy_management_check(auth_dir):
    try:
        key = (auth_dir / "management-key").read_text(encoding="utf-8").strip()
        if not key or len(key) > 4096 or "\n" in key or "\r" in key:
            return Probe(False, error="no management key")
        return http_check("127.0.0.1", 8317, "/v0/management/auth-files", 200,
                          headers={"Authorization": "Bearer " + key})
    except (OSError, UnicodeError):
        return Probe(False, error="no management key")


def proxy_models_check(directory):
    """Check an enabled internal key only against loopback, without device telemetry."""
    try:
        users = json.loads((directory / "gateway-users.json").read_text(encoding="utf-8"))["users"]
        if not isinstance(users, list) or len(users) > 1000:
            return False
        for user in users:
            if not isinstance(user, dict) or user.get("enabled") is not True:
                continue
            name, expected = user.get("name", ""), user.get("keyHash", "")
            if not isinstance(name, str) or not re.fullmatch(r"[a-z][a-z0-9_-]{0,40}", name):
                continue
            if not isinstance(expected, str) or not re.fullmatch(r"[a-f0-9]{64}", expected):
                continue
            try:
                key = (directory / "team-keys" / (name + ".key")).read_text(encoding="utf-8").strip()
            except (OSError, UnicodeError):
                continue
            if not re.fullmatch(r"[A-Za-z0-9_-]{40,128}", key):
                continue
            if not hmac.compare_digest(hashlib.sha256(key.encode()).hexdigest(), expected):
                continue
            return http_check("127.0.0.1", 8317, "/v1/models", 200,
                              headers={"Authorization": "Bearer " + key})
        return Probe(False, error="no usable member key")
    except (OSError, UnicodeError, ValueError, TypeError, KeyError):
        return Probe(False, error="no usable member key")


def systemd_status(service, runner=subprocess.run):
    try:
        result = runner(["/usr/bin/systemctl", "--user", "show", UNITS[service], "-p",
                         "LoadState,ActiveState,MainPID,NRestarts,ExecMainStatus"],
                        capture_output=True, text=True, timeout=5)
        if result.returncode:
            return "unknown"
        values = dict(line.split("=", 1) for line in result.stdout.splitlines() if "=" in line)
        SERVICE_DETAILS[service] = {key: int(values[name]) for key, name in
                                    (("pid", "MainPID"), ("runs", "NRestarts"), ("lastExitCode", "ExecMainStatus"))
                                    if values.get(name, "").isdigit()}
        if values.get("LoadState") != "loaded":
            return "missing"
        state = values.get("ActiveState")
        if state in ("active", "reloading"):
            return "running"
        # systemd is already starting or stopping it.
        return "unknown" if state in ("activating", "deactivating") else "stopped"
    except (OSError, subprocess.SubprocessError):
        return "unknown"


def service_status(service, runner=subprocess.run):
    if LINUX:
        return systemd_status(service, runner)
    target = f"gui/{os.getuid()}/{LABEL_PREFIX}{service}"
    try:
        result = runner(["/bin/launchctl", "print", target], capture_output=True, text=True, timeout=5)
        if result.returncode == 113:
            return "missing"
        if result.returncode:
            return "unknown"
        SERVICE_DETAILS[service] = launchd_details(result.stdout)
        if re.search(r"^\s*state = running\s*$", result.stdout, re.MULTILINE) and re.search(
                r"^\s*pid = \d+\s*$", result.stdout, re.MULTILINE):
            return "running"
        return "stopped"
    except (OSError, subprocess.SubprocessError):
        return "unknown"


def launchd_details(text):
    """Process id, start count and last exit from `launchctl print`."""
    details = {}
    for key, pattern in (("pid", r"^\tpid = (\d+)$"), ("runs", r"^\truns = (\d+)$"),
                         ("lastExitCode", r"^\tlast exit code = (.+)$"),
                         ("lastExit", r"^\tlast exit reason = (.+)$"),
                         ("lastSignal", r"^\tlast terminating signal = (.+)$")):
        match = re.search(pattern, text, re.MULTILINE)
        if match:
            value = match.group(1).strip()[:80]
            details[key] = int(value) if key in ("pid", "runs") else value
    return details


def start_service(service, status, runner=subprocess.run):
    """Start a stopped/unloaded job without killing an existing process."""
    if service not in SERVICES:
        return False
    domain = f"gui/{os.getuid()}"
    label = LABEL_PREFIX + service
    if LINUX:
        if status != "stopped":
            return False
        # The failover companion stopped this tunnel on purpose; it restores it.
        if service == "tunnel" and (Path.home() / ".local/share/hub-ha/parked").exists():
            return False
        command = ["/usr/bin/systemctl", "--user", "start", "--no-block", UNITS[service]]
    elif status == "stopped":
        command = ["/bin/launchctl", "kickstart", f"{domain}/{label}"]
    elif status == "missing":
        plist = Path.home() / "Library" / "LaunchAgents" / (label + ".plist")
        if not plist.is_file():
            return False
        command = ["/bin/launchctl", "bootstrap", domain, str(plist)]
    else:
        return False
    try:
        result = runner(command, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=8)
        return result.returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def restart_frozen(state, statuses, now, runner=subprocess.run):
    """Restart services that are running but give no answer at all.

    An HTTP error is an answer, so it never causes a restart. By this point the
    standby hub is already serving members.
    """
    restarted = []
    if not LINUX:
        return restarted
    attempts = state.setdefault("frozenRestarts", {})
    for check, service in FROZEN_CHECKS.items():
        since = state["checks"].get(check, {}).get("failingSince")
        if (statuses.get(service) != "running" or not isinstance(since, (int, float)) or now - since < FROZEN_SECONDS
                or LAST_PROBES.get(check, {}).get("error") not in ("timeout", "refused", "reset")
                or now - attempts.get(service, 0) < FROZEN_RETRY_SECONDS):
            continue
        attempts[service] = now
        try:
            result = runner(["/usr/bin/systemctl", "--user", "restart", "--no-block", UNITS[service]],
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=8)
            log(f"{service} service was not answering; restart {'requested' if result.returncode == 0 else 'failed'}.")
            restarted.append(service)
        except (OSError, subprocess.SubprocessError):
            log(f"{service} service was not answering; restart failed.")
        break  # The others may only be failing because of this one.
    return restarted


def collect_checks(directory=DIRECTORY, auth_dir=AUTH_DIR):
    """Gather checks in parallel, with no model generation or external user keys."""
    jobs = {
        "proxy-management": lambda: proxy_management_check(auth_dir),
        "proxy-models": lambda: proxy_models_check(directory),
        "gateway-api": lambda: http_check("127.0.0.1", 18317, "/v1/models", 401),
        "public-api": lambda: http_check(HOST, PORT, "/v1/models", 401, secure=True),
    }
    if WEBSITE:
        jobs["portal-local"] = lambda: http_check("127.0.0.1", 18318, "/", 200, MARKER, {"Host": HOST})
        jobs["gateway-local"] = lambda: http_check("127.0.0.1", 18317, "/", 200, MARKER, {"Host": HOST})
        jobs["public-portal"] = lambda: http_check(HOST, PORT, "/", 200, MARKER, secure=True)
    def webhook_ok():
        try:
            load_webhook(directory)
            return True
        except (OSError, ValueError, UnicodeError):
            return False
    jobs["discord-config"] = webhook_ok
    for service in SERVICES:
        jobs["service-" + service] = lambda service=service: service_status(service)
    checks, statuses = {}, {}
    LAST_PROBES.clear()
    SERVICE_DETAILS.clear()
    with concurrent.futures.ThreadPoolExecutor(max_workers=len(jobs)) as executor:
        futures = {executor.submit(job): name for name, job in jobs.items()}
        for future in concurrent.futures.as_completed(futures):
            name = futures[future]
            try:
                result = future.result()
            except Exception as error:
                result = "unknown" if name.startswith("service-") else Probe(False, error=classify_error(error))
            if name.startswith("service-"):
                statuses[name[8:]] = result
                checks[name] = result == "running"
                record = {"ok": result == "running", "state": result}
                record.update(SERVICE_DETAILS.get(name[8:], {}))
                if result != "running":
                    record["error"] = "service"
                LAST_PROBES[name] = record
            else:
                checks[name] = bool(result) and (result is True or isinstance(result, Probe))
                LAST_PROBES[name] = result.as_dict() if isinstance(result, Probe) else {"ok": checks[name]}
    return checks, statuses


def run_command(arguments, timeout=5):
    try:
        result = subprocess.run(arguments, capture_output=True, text=True, timeout=timeout)
        return result.stdout if result.returncode == 0 else ""
    except (OSError, subprocess.SubprocessError):
        return ""


def tunnel_readiness(pid):
    """Ask the hub's cloudflared how many edge connections it holds."""
    if not pid:
        return None
    listing = run_command(["/usr/bin/lsof" if LINUX else "/usr/sbin/lsof", "-nP", "-a", "-p", str(pid), "-iTCP", "-sTCP:LISTEN", "-Fn"])
    for port in re.findall(r"^n127\.0\.0\.1:(\d+)$", listing, re.MULTILINE):
        connection = None
        try:
            connection = http.client.HTTPConnection("127.0.0.1", int(port), timeout=3)
            connection.request("GET", "/ready")
            response = connection.getresponse()
            body = json.loads(response.read(4096) or b"{}")
            if isinstance(body, dict) and "readyConnections" in body:
                return {"ready": response.status == 200, "connections": body.get("readyConnections")}
        except Exception:
            continue
        finally:
            if connection is not None:
                connection.close()
    return {"ready": None, "error": "metrics endpoint not found"}


def host_health():
    health = {}
    try:
        health["load"] = [round(value, 2) for value in os.getloadavg()]
    except OSError:
        pass
    if LINUX:
        try:
            memory = {line.split(":")[0]: int(line.split()[1]) for line in Path("/proc/meminfo").read_text().splitlines()}
            health["memFreePct"] = round(100 * memory["MemAvailable"] / memory["MemTotal"])
            health["swapUsedMB"] = round((memory["SwapTotal"] - memory["SwapFree"]) / 1024)
        except (OSError, KeyError, ValueError, IndexError, ZeroDivisionError):
            pass
        return health
    level = run_command(["/usr/sbin/sysctl", "-n", "kern.memorystatus_level"]).strip()
    if level.isdigit():
        health["memFreePct"] = int(level)
    swap = re.search(r"used = ([\d.]+)M", run_command(["/usr/sbin/sysctl", "-n", "vm.swapusage"]))
    if swap:
        health["swapUsedMB"] = round(float(swap.group(1)))
    return health


def process_stats(pids):
    """CPU, memory and age of the hub's own processes."""
    pids = {name: pid for name, pid in pids.items() if isinstance(pid, int) and pid > 0}
    if not pids:
        return {}
    output = run_command(["/bin/ps", "-o", "pid=,pcpu=,rss=,etime=", "-p", ",".join(str(pid) for pid in pids.values())])
    by_pid = {}
    for line in output.splitlines():
        parts = line.split()
        if len(parts) == 4 and parts[0].isdigit():
            try:
                by_pid[int(parts[0])] = {"cpu": float(parts[1]), "rssMB": round(int(parts[2]) / 1024), "age": parts[3]}
            except ValueError:
                pass
    return {name: dict(by_pid[pid], pid=pid) for name, pid in pids.items() if pid in by_pid}


def worker_pids(directory):
    """Supervised services do their work in a worker process beneath the supervisor."""
    pids = {}
    for service in ("gateway", "portal", "monitor"):
        try:
            status = json.loads((directory / "run" / (service + ".json")).read_text(encoding="utf-8"))
            if isinstance(status.get("worker"), int):
                pids[service + "-worker"] = status["worker"]
        except (OSError, ValueError, AttributeError):
            pass
    return pids


def connection_counts():
    """TCP connections by state on the hub's local ports (a pile-up shows a stall)."""
    counts = {}
    if LINUX:
        for line in run_command(["/usr/bin/ss", "-Htan"]).splitlines():
            parts = line.split()
            port = parts[3].rsplit(":", 1)[-1] if len(parts) > 3 else ""
            if port in ("8317", "18317", "18318"):
                bucket = counts.setdefault(port, {})
                bucket[parts[0]] = bucket.get(parts[0], 0) + 1
        return counts
    for line in run_command(["/usr/sbin/netstat", "-an", "-p", "tcp"]).splitlines():
        parts = line.split()
        if len(parts) < 6 or not parts[0].startswith("tcp"):
            continue
        local, state = parts[3], parts[5]
        port = local.rsplit(".", 1)[-1]
        if port in ("8317", "18317", "18318"):
            bucket = counts.setdefault(port, {})
            bucket[state] = bucket.get(state, 0) + 1
    return counts


def top_processes(limit=12):
    rows = []
    for line in run_command(["/bin/ps", "-Ao", "pid=,pcpu=,rss=,comm="] + (["--sort=-pcpu"] if LINUX else ["-r"])).splitlines()[:limit]:
        parts = line.split(None, 3)
        if len(parts) == 4:
            try:
                rows.append({"pid": int(parts[0]), "cpu": float(parts[1]), "rssMB": round(int(parts[2]) / 1024),
                             "command": os.path.basename(parts[3])[:60]})
            except ValueError:
                pass
    return rows


def gather_diagnostics(directory, checks):
    """Context for every run; a fuller snapshot whenever something is failing."""
    pids = {name: details.get("pid") for name, details in SERVICE_DETAILS.items()}
    pids.update(worker_pids(directory))
    diagnostics = {"host": host_health(), "processes": process_stats(pids)}
    if WEBSITE and "tunnel" in SERVICE_DETAILS:
        diagnostics["tunnel"] = tunnel_readiness(SERVICE_DETAILS["tunnel"].get("pid"))
    tunnel_down = diagnostics.get("tunnel") and diagnostics["tunnel"].get("ready") is False
    if not all(checks.values()) or tunnel_down:
        diagnostics["snapshot"] = {"connections": connection_counts(), "topProcesses": top_processes()}
    return diagnostics


def write_diagnostics(directory, now, checks, extra):
    """Append one line per run to diagnostics/watchdog-YYYY-MM-DD.jsonl."""
    folder = directory / "diagnostics"
    try:
        folder.mkdir(mode=0o700, exist_ok=True)
        moment = datetime.datetime.fromtimestamp(now, datetime.timezone.utc)
        record = {"t": moment.isoformat(timespec="seconds"), "type": "watchdog",
                  "checks": {name: LAST_PROBES.get(name, {"ok": ok}) for name, ok in sorted(checks.items())}}
        record.update(extra or {})
        with open(folder / f"watchdog-{moment.date().isoformat()}.jsonl", "a", encoding="utf-8") as file:
            file.write(json.dumps(record, separators=(",", ":")) + "\n")
        cutoff = (moment - datetime.timedelta(days=DIAGNOSTICS_RETENTION_DAYS)).date().isoformat()
        for old in folder.glob("watchdog-*.jsonl"):
            day = old.name[len("watchdog-"):-len(".jsonl")]
            if re.fullmatch(r"\d{4}-\d{2}-\d{2}", day) and day < cutoff:
                old.unlink()
    except OSError:
        pass


def initial_state():
    return {"version": 1, "checks": {}, "incidentOpen": False, "lastAlertAt": 0,
            "recoveryAttempts": {}, "nextDeliveryAt": 0, "pending": []}


def read_state(directory):
    file = directory / "watchdog-state.json"
    try:
        state = json.loads(file.read_text(encoding="utf-8"))
        if (state.get("version") != 1 or not isinstance(state.get("checks"), dict)
                or not isinstance(state.get("pending"), list)
                or not isinstance(state.get("recoveryAttempts"), dict)):
            raise ValueError("invalid watchdog state")
        return state
    except FileNotFoundError:
        return initial_state()


def save_state(directory, state):
    descriptor, temporary = tempfile.mkstemp(prefix=".watchdog-", dir=directory)
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as file:
            json.dump(state, file, separators=(",", ":"))
            file.write("\n")
        os.replace(temporary, directory / "watchdog-state.json")
    finally:
        try:
            os.unlink(temporary)
        except FileNotFoundError:
            pass


def queue_event(state, content):
    state["pending"].append({"content": content, "attempts": 0, "nextAttemptAt": 0})


def update_incidents(state, checks, now, reasons=None):
    """Require repeated probe failures and successes; service exits alert promptly."""
    reasons = reasons or {}
    before = {name for name, value in state["checks"].items() if value.get("active")}
    for name, ok in checks.items():
        current = state["checks"].setdefault(name, {"failures": 0, "successes": 0, "active": False})
        if not ok and reasons.get(name):
            current["reason"] = reasons[name]
        if ok:
            current.pop("failingSince", None)
            current["failures"] = 0
            current["successes"] = min(current["successes"] + 1, 2)
            if current["successes"] >= 2:
                current["active"] = False
        else:
            current.setdefault("failingSince", now)
            current["successes"] = 0
            current["failures"] = min(current["failures"] + 1, 2)
            if current["failures"] >= (1 if name.startswith("service-") else 2):
                current["active"] = True
    active = {name for name, value in state["checks"].items() if value.get("active")}
    additions = active - before
    if active and (not state["incidentOpen"] or additions or now - state["lastAlertAt"] >= REMINDER_SECONDS):
        description = ", ".join(NAMES[name] + (f" ({state['checks'][name]['reason']})" if state["checks"][name].get("reason") else "")
                                for name in sorted(active) if name in NAMES)
        if not state["incidentOpen"]:
            since = [state["checks"][name].get("failingSince", now) for name in active]
            state["incidentStartedAt"] = min(value for value in since if isinstance(value, (int, float)))
        queue_event(state, "🚨 Multi-Account Hub availability problem\nAffected: " + description +
                    "\nThe watchdog attempts to start stopped services; " + ("restarts ones that stop answering." if LINUX else "running services are not interrupted.") + "\n" + URL)
        state["incidentOpen"] = True
        state["lastAlertAt"] = now
        return "problem"
    if not active and state["incidentOpen"]:
        started = state.pop("incidentStartedAt", None)
        duration = ""
        if isinstance(started, (int, float)) and now >= started:
            minutes = max(1, round((now - started) / 60))
            duration = f" Problem lasted about {minutes} minute{'s' if minutes != 1 else ''}."
        for value in state["checks"].values():
            value.pop("reason", None)
        queue_event(state, "✅ Multi-Account Hub availability checks have recovered." + duration + "\n" + URL)
        state["incidentOpen"] = False
        return "recovered"
    return None


def attempt_delivery(directory, state, now, deliver=deliver_discord):
    if not state["pending"] or now < state.get("nextDeliveryAt", 0):
        return None
    event = state["pending"][0]
    if now < event.get("nextAttemptAt", 0):
        return None
    result = deliver(directory, event["content"])
    status = result["status"]
    if 200 <= status < 300:
        state["pending"].pop(0)
        state["nextDeliveryAt"] = now + result.get("reset", 0)
        return "delivered"
    event["attempts"] = min(event.get("attempts", 0) + 1, 1000000)
    backoff = min(3600, 5 * 2 ** min(event["attempts"] - 1, 10))
    if status == 429 and result.get("retry", 0) > 0:
        backoff = max(1, min(MAX_RETRY_SECONDS, result["retry"]))
    event["nextAttemptAt"] = now + backoff
    if status == 429:
        state["nextDeliveryAt"] = event["nextAttemptAt"]
    return "failed"


def note_restarts(state, statuses):
    """Log when a hub service is running under a new process id, with launchd's last exit."""
    pids = state.setdefault("pids", {})
    for service in statuses:
        details = SERVICE_DETAILS.get(service, {})
        pid = details.get("pid")
        if not isinstance(pid, int):
            continue
        previous = pids.get(service)
        if isinstance(previous, int) and previous != pid:
            exit_text = ", ".join(f"{key} {details[key]}" for key in ("lastExit", "lastExitCode", "lastSignal") if key in details)
            log(f"{service} service restarted (pid {previous} -> {pid}" + (f"; {exit_text}" if exit_text else "") + ").")
        pids[service] = pid


def run_once(directory=DIRECTORY, auth_dir=AUTH_DIR, now=None, collect=collect_checks,
             start=start_service, deliver=deliver_discord, diagnose=None):
    now = time.time() if now is None else now
    state = read_state(directory)
    last_run = state.get("lastRunAt")
    if isinstance(last_run, (int, float)) and now - last_run > MISSED_CHECK_SECONDS:
        minutes = int((now - last_run) // 60)
        queue_event(state, f"⚠️ Multi-Account Hub watchdog resumed after about {minutes} minutes without a check."
                    "\nHub availability during that time could not be verified.\n" + URL)
    checks, statuses = collect(directory, auth_dir)
    for service, status in statuses.items():
        previous = state["recoveryAttempts"].get(service, 0)
        if status in ("stopped", "missing") and now - previous >= RECOVERY_RETRY_SECONDS:
            started = start(service, status)
            state["recoveryAttempts"][service] = now
            log(f"Start {'requested' if started else 'failed'} for {service} service.")
    probes = {name: LAST_PROBES[name] for name in checks if name in LAST_PROBES}
    reasons = {name: describe_failure(record) for name, record in probes.items() if not record.get("ok")}
    extra = {}
    if diagnose is not None:
        try:
            extra = diagnose(directory, checks)
        except Exception as error:
            extra = {"diagnosticsError": type(error).__name__}
    write_diagnostics(directory, now, checks, extra)
    note_restarts(state, statuses)
    if reasons:
        log("Failing: " + "; ".join(f"{NAMES.get(name, name)} ({reason})" for name, reason in sorted(reasons.items())) + ".")
    transition = update_incidents(state, checks, now, reasons)
    restart_frozen(state, statuses, now)
    state["lastRunAt"] = now
    # Persist the incident before sending, so a process crash cannot lose it.
    save_state(directory, state)
    result = attempt_delivery(directory, state, now, deliver)
    save_state(directory, state)
    if transition:
        log("Availability " + transition + ".")
    if result == "failed":
        log("Discord notification unavailable; delivery will be retried.")
    return state


def main():
    os.umask(0o077)
    # This hub has moved to another machine; its services are off on purpose.
    if (DIRECTORY / "retired").exists():
        return 0
    lock_file = DIRECTORY / "watchdog.lock"
    with lock_file.open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return 0
        try:
            configure()
            state = run_once(diagnose=gather_diagnostics)
            if "--verbose" in sys.argv[1:]:
                failures = [NAMES.get(name, name) for name, result in state["checks"].items() if result["failures"]]
                print("Checks: " + (", ".join(sorted(failures)) if failures else "healthy"))
                print("Queued notifications: " + str(len(state["pending"])))
            return 0
        except Exception as error:
            # Do not print exception text; it may contain private configuration.
            # The error type and where it happened are enough to find the cause.
            frames = [f"{frame.name}:{frame.lineno}" for frame in traceback.extract_tb(error.__traceback__)
                      if Path(frame.filename).name == "watchdog.py"]
            log(f"Watchdog failed ({type(error).__name__} at {' > '.join(frames) or 'unknown'}); "
                "see configuration and file permissions.")
            return 1


if __name__ == "__main__":
    sys.exit(main())
