#!/usr/bin/env python3
"""Update the hub's Codex, Claude, and Antigravity CLIs and model catalogs.

The previous Codex and Antigravity releases remain available for rollback. No
prompts or credentials are logged, and active releases are switched only after
new installations pass local startup checks.
"""
import datetime
import fcntl
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import tempfile
import threading
import urllib.request

BASE = Path.home() / ".local/share/cliproxy-hub"
RELEASES = BASE / "codex-releases"
CURRENT = BASE / "codex-current"
CLAUDE = Path.home() / ".local/bin/claude"
ANTIGRAVITY_BASE = Path.home() / ".local/share/antigravity-cli"
ANTIGRAVITY_WRAPPER = Path.home() / ".local/bin/agy"
ANTIGRAVITY_MANIFEST_URL = (
    "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/darwin_arm64.json"
)
ANTIGRAVITY_DOWNLOAD_PREFIX = "https://storage.googleapis.com/antigravity-public/"
LINUX = platform.system() == "Linux"
# A Linux hub uses the Node.js installed beside it.
LINUX_NODE = Path.home() / ".local/hub-tools/node/bin"
NPM = LINUX_NODE / "npm" if LINUX else Path("/opt/homebrew/bin/npm")
LOG = BASE / "cli-update.log"
os.umask(0o077)
ENV = os.environ.copy()
ENV.update({"PATH": "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin", "NO_COLOR": "1"})
if LINUX:
    ENV["PATH"] = f"{LINUX_NODE}:{ENV['PATH']}"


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
        process = subprocess.Popen([str(path), "app-server"], env=env, stdin=subprocess.PIPE,
                                   stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
        # Keep stdin open until it answers: on Linux it exits as soon as stdin closes.
        timer = threading.Timer(20, process.kill)
        timer.start()
        try:
            process.stdin.write(json.dumps(request) + "\n")
            process.stdin.flush()
            for line in process.stdout:
                try:
                    message = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if message.get("id") == 1 and "result" in message and "error" not in message:
                    return
        finally:
            timer.cancel()
            process.kill()
            process.wait()
            process.stdin.close()
            process.stdout.close()
    raise RuntimeError("Codex app-server initialization failed")


def update_codex():
    if not NPM.is_file():
        return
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
    # On a Linux server the machine manages its own codex command.
    target = CURRENT / "node_modules/.bin/codex"
    if LINUX or not target.is_file():
        return
    link = CLAUDE.parent / "codex"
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


def update_antigravity():
    # Update the direct-managed Antigravity CLI (macOS arm64) every 30 minutes
    # alongside Codex and Claude, verifying host, SHA-512, and --version.
    if not (ANTIGRAVITY_BASE / "managed-by-update-ai-clis").is_file():
        return
    if platform.system() != "Darwin" or platform.machine() != "arm64":
        return
    with urllib.request.urlopen(ANTIGRAVITY_MANIFEST_URL, timeout=30) as response:
        manifest = json.load(response)
    version = manifest.get("version", "")
    url = manifest.get("url", "")
    expected_sha = manifest.get("sha512", "")
    if not re.fullmatch(r"\d+\.\d+\.\d+", version):
        raise RuntimeError("antigravity manifest returned an invalid version")
    if not url.startswith(ANTIGRAVITY_DOWNLOAD_PREFIX):
        raise RuntimeError("antigravity manifest download host not allowed")
    if not re.fullmatch(r"[0-9a-f]{128}", expected_sha):
        raise RuntimeError("antigravity manifest returned an invalid sha512")
    target = ANTIGRAVITY_BASE / version / "antigravity"
    current_link = ANTIGRAVITY_BASE / "current"
    current = current_link.resolve().name if current_link.exists() else None
    if current == version and target.is_file():
        log(f"Antigravity already current: {version}")
        return
    if not target.is_file():
        with tempfile.TemporaryDirectory(prefix=".install-", dir=ANTIGRAVITY_BASE) as tmp:
            tgz = Path(tmp) / "cli.tar.gz"
            with urllib.request.urlopen(url, timeout=600) as response, tgz.open("wb") as out:
                shutil.copyfileobj(response, out)
            if hashlib.sha512(tgz.read_bytes()).hexdigest() != expected_sha:
                raise RuntimeError("antigravity archive sha512 mismatch")
            extracted = Path(tmp) / "x"
            extracted.mkdir()
            run(["/usr/bin/tar", "-xzf", str(tgz), "-C", str(extracted)], timeout=120)
            exe = next((p for p in extracted.rglob("antigravity") if p.is_file()), None)
            if exe is None:
                raise RuntimeError("antigravity executable missing from archive")
            exe.chmod(0o755)
            check_env = {**ENV, "AGY_CLI_DISABLE_AUTO_UPDATE": "true"}
            subprocess.run([str(exe), "--version"], env=check_env, stdout=subprocess.PIPE,
                           stderr=subprocess.PIPE, text=True, timeout=30, check=True)
            (ANTIGRAVITY_BASE / version).mkdir(parents=True, exist_ok=True)
            os.replace(exe, target)
    temporary = ANTIGRAVITY_BASE / f".current-{os.getpid()}"
    try:
        temporary.symlink_to(version, target_is_directory=True)
        os.replace(temporary, current_link)
    finally:
        temporary.unlink(missing_ok=True)
    if not ANTIGRAVITY_WRAPPER.exists():
        ANTIGRAVITY_WRAPPER.write_text(
            '#!/bin/bash\nAGY_CLI_DISABLE_AUTO_UPDATE="true" exec "$HOME/.local/share/antigravity-cli/current/antigravity" "$@"\n',
            encoding="utf-8",
        )
        ANTIGRAVITY_WRAPPER.chmod(0o755)
    # Keep the two newest releases for rollback.
    releases = sorted(
        (p for p in ANTIGRAVITY_BASE.iterdir() if p.is_dir() and re.fullmatch(r"\d+\.\d+\.\d+", p.name)),
        key=lambda p: tuple(int(part) for part in p.name.split(".")),
    )
    for stale in releases[:-2]:
        shutil.rmtree(stale)
    log(f"Antigravity updated: {current} -> {version}")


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
                         ("Proxy Claude version", sync_claude_header_version),
                         ("Antigravity", update_antigravity)):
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
        # Add Claude, Codex, and Antigravity models the upstream catalog lags behind.
        try:
            here = Path(__file__).resolve().parent
            sync_script = here / "scripts/sync-model-catalogs.py"
            if not sync_script.is_file():
                sync_script = here / "sync-model-catalogs.py"
            if not sync_script.is_file():
                sync_script = BASE / "scripts/sync-model-catalogs.py"
            output = run(["/usr/bin/python3", str(sync_script)], timeout=120).stdout
            for line in output.splitlines():
                if line.startswith("Latest models: "):
                    log(line)
        except Exception as exc:
            failures += 1
            log(f"Model catalog sync failed: {type(exc).__name__}")
        if failures:
            raise SystemExit(1)


if __name__ == "__main__":
    main()
