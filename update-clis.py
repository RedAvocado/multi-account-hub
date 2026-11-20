#!/usr/bin/env python3
"""Update only the hub's Codex CLI and the user's native Claude CLI.

The previous Codex releases remain available for rollback. No prompts or
credentials are logged, and the active release is switched only after a new
installation passes local startup checks.
"""
import datetime
import fcntl
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

BASE = Path.home() / ".local/share/cliproxy-hub"
RELEASES = BASE / "codex-releases"
CURRENT = BASE / "codex-current"
CLAUDE = Path.home() / ".local/bin/claude"
NPM = Path("/opt/homebrew/bin/npm")
LOG = BASE / "cli-update.log"
os.umask(0o077)
ENV = os.environ.copy()
ENV.update({"PATH": "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin", "NO_COLOR": "1"})


def log(message):
    stamp = datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds")
    with LOG.open("a", encoding="utf-8") as output:
        output.write(f"{stamp} {message}\n")
    os.chmod(LOG, 0o600)


def run(args, timeout=180):
    return subprocess.run(args, env=ENV, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                          text=True, timeout=timeout, check=True)


def codex_version(path):
    output = run([str(path), "--version"], timeout=20).stdout.strip()
    match = re.fullmatch(r"codex-cli (\d+\.\d+\.\d+)", output)
    if not match:
        raise RuntimeError("installed Codex version could not be verified")
    return match.group(1)


def check_app_server(path):
    # Verify the protocol T3 uses without signing in or sending model requests.
    request = {"jsonrpc": "2.0", "id": 1, "method": "initialize",
               "params": {"clientInfo": {"name": "hub-update-check", "version": "1.0"},
                          "capabilities": {"experimentalApi": True}}}
    with tempfile.TemporaryDirectory(prefix="hub-cli-check-") as home:
        env = {**ENV, "CODEX_HOME": home}
        result = subprocess.run([str(path), "app-server"], input=json.dumps(request) + "\n",
                                env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                text=True, timeout=20, check=True)
        for line in result.stdout.splitlines():
            try:
                message = json.loads(line)
            except json.JSONDecodeError:
                continue
            if message.get("id") == 1 and "result" in message and "error" not in message:
                return
    raise RuntimeError("Codex app-server initialization failed")


def update_codex():
    raw = run([str(NPM), "view", "@openai/codex", "version", "--json"], timeout=60).stdout
    version = json.loads(raw)
    if not isinstance(version, str) or not re.fullmatch(r"\d+\.\d+\.\d+", version):
        raise RuntimeError("npm returned an invalid stable Codex version")
    active = CURRENT / "node_modules/.bin/codex"
    if active.is_file() and codex_version(active) == version:
        log(f"Codex already current: {version}")
        return
    RELEASES.mkdir(mode=0o700, parents=True, exist_ok=True)
    release = RELEASES / version
    binary = release / "node_modules/.bin/codex"
    if not binary.is_file() or codex_version(binary) != version:
        if release.exists():
            raise RuntimeError(f"existing release {version} did not validate; retained unchanged")
        stage = Path(tempfile.mkdtemp(prefix=".install-", dir=RELEASES))
        try:
            run([str(NPM), "install", "--prefix", str(stage), "--no-save", "--ignore-scripts",
                 "--no-audit", "--no-fund", "--no-package-lock", "--no-progress",
                 f"@openai/codex@{version}"], timeout=300)
            staged_binary = stage / "node_modules/.bin/codex"
            if codex_version(staged_binary) != version:
                raise RuntimeError("staged Codex version did not match the requested version")
            check_app_server(staged_binary)
            stage.rename(release)
        finally:
            if stage.exists():
                shutil.rmtree(stage)
    check_app_server(binary)
    temporary = BASE / f".codex-current-{os.getpid()}"
    try:
        temporary.symlink_to(os.path.relpath(release, BASE), target_is_directory=True)
        os.replace(temporary, CURRENT)
    finally:
        temporary.unlink(missing_ok=True)
    log(f"Codex updated to {version}; previous release retained")


def link_codex_command():
    # Make the terminal `codex` follow the hub release. ~/.local/bin precedes
    # /opt/homebrew/bin on PATH, whose root-owned npm copy cannot self-update.
    link = CLAUDE.parent / "codex"
    target = CURRENT / "node_modules/.bin/codex"
    if link.is_symlink() and os.readlink(link) == str(target):
        return
    if link.exists() and not link.is_symlink():
        raise RuntimeError(f"{link} is not a symlink; left unchanged")
    temporary = link.with_name(f".codex-link-{os.getpid()}")
    try:
        temporary.symlink_to(target)
        os.replace(temporary, link)
    finally:
        temporary.unlink(missing_ok=True)
    log(f"Linked {link} to the hub Codex release")


def update_claude():
    if not CLAUDE.is_file():
        raise RuntimeError("native Claude executable is missing")
    before = run([str(CLAUDE), "--version"], timeout=20).stdout.strip()
    run([str(CLAUDE), "update"], timeout=300)
    after = run([str(CLAUDE), "--version"], timeout=20).stdout.strip()
    log(f"Claude check completed: {before} -> {after}")


PROXY_CONFIG = BASE / "guarded-config.yaml"
CLAUDE_UA_LINE = re.compile(r'^(\s+user-agent:\s*)"claude-cli/[^"]*"', re.MULTILINE)


def sync_claude_header_version():
    # The proxy reports one Claude Code version upstream for every request, and its
    # compiled-in default goes stale (newer models reject old versions). Keep the
    # configured version equal to the installed, just-updated Claude Code. The proxy
    # hot-reloads its config, so no restart is needed.
    output = run([str(CLAUDE), "--version"], timeout=20).stdout.strip()
    match = re.match(r"(\d+\.\d+\.\d+) \(Claude Code\)", output)
    if not match:
        raise RuntimeError("installed Claude version could not be verified")
    wanted = f'claude-cli/{match.group(1)} (external, cli)'
    text = PROXY_CONFIG.read_text(encoding="utf-8")
    if len(CLAUDE_UA_LINE.findall(text)) != 1:
        raise RuntimeError("expected exactly one Claude user-agent line in proxy config")
    updated = CLAUDE_UA_LINE.sub(lambda m: f'{m.group(1)}"{wanted}"', text)
    if updated == text:
        return
    temporary = PROXY_CONFIG.with_name(f".{PROXY_CONFIG.name}.{os.getpid()}")
    try:
        temporary.write_text(updated, encoding="utf-8")
        os.chmod(temporary, PROXY_CONFIG.stat().st_mode & 0o777)
        os.replace(temporary, PROXY_CONFIG)
    finally:
        temporary.unlink(missing_ok=True)
    log(f"Proxy Claude version set to {match.group(1)}")


def main():
    BASE.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (BASE / "cli-update.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        failures = 0
        for name, fn in (("Codex", update_codex), ("Codex command", link_codex_command),
                         ("Claude", update_claude),
                         ("Proxy Claude version", sync_claude_header_version)):
            try:
                fn()
            except Exception as exc:
                failures += 1
                # Avoid storing subprocess output, environment, or request contents.
                # RuntimeError messages are written by this script and safe to log;
                # a failed command logs only its program name and exit status.
                detail = type(exc).__name__
                if isinstance(exc, RuntimeError):
                    detail += f": {exc}"
                elif isinstance(exc, subprocess.CalledProcessError):
                    detail += f": {Path(str(exc.cmd[0])).name} {exc.cmd[1] if len(exc.cmd) > 1 else ''} exited {exc.returncode}"
                elif isinstance(exc, subprocess.TimeoutExpired):
                    detail += f": {Path(str(exc.cmd[0])).name} timed out"
                log(f"{name} update check failed: {detail}")
        # Add Codex models the upstream proxy catalog has not listed yet.
        try:
            run(["/usr/bin/python3", str(BASE / "scripts/sync-model-catalogs.py")], timeout=120)
        except Exception as exc:
            failures += 1
            log(f"Model catalog sync failed: {type(exc).__name__}")
        if failures:
            raise SystemExit(1)


if __name__ == "__main__":
    main()
