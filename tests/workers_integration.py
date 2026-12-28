#!/usr/bin/env python3
"""Worker keys end to end: the real gateway, guarded proxy and key router, with
synthetic credentials and a local upstream. Needs the built proxy and router."""
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request

BASE = Path(__file__).resolve().parent.parent
PROXY = Path(os.environ.get('HUB_TEST_PROXY') or BASE / 'cliproxyapi-guarded')
# The router plugin is a .dylib on macOS and a .so elsewhere; HUB_TEST_ROUTER names a build to test.
ROUTER = Path(os.environ.get('HUB_TEST_ROUTER') or BASE / ('key-router-source/out/key-router.' + ('dylib' if sys.platform == 'darwin' else 'so')))
NODE = shutil.which('node') or 'node'
MEMBER_KEY = 'synthetic-member-' + 'k' * 30
MANAGEMENT = 'synthetic-management'


def free_port():
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        return sock.getsockname()[1]


class FakeUpstream(BaseHTTPRequestHandler):
    def do_POST(self):
        self.server.seen.append(self.headers.get('Authorization', ''))
        self.rfile.read(int(self.headers.get('Content-Length', '0')))
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.end_headers()
        self.wfile.write(b'data: {"type":"response.completed","response":{"id":"synthetic-response","object":"response","status":"completed","output":[],"usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}}}\n\n')

    def log_message(self, *args):
        pass


def credential_id(key, base_url):
    parts = ['codex:apikey', key, base_url, '', '', '']
    return 'codex:apikey:' + hashlib.sha256('\0'.join(parts).encode()).hexdigest()[:12]


def call(port, path, key=None, data=None, method=None, headers=None):
    h = {'Content-Type': 'application/json', **(headers or {})}
    if key:
        h['Authorization'] = 'Bearer ' + key
    body = json.dumps(data).encode() if data is not None else None
    req = urllib.request.Request(f'http://127.0.0.1:{port}{path}', data=body, headers=h, method=method)
    try:
        with urllib.request.urlopen(req, timeout=15) as res:
            return res.status, res.read()
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read()


def main():
    proxy_port, gateway_port, upstream_port = free_port(), free_port(), free_port()
    upstream = ThreadingHTTPServer(('127.0.0.1', upstream_port), FakeUpstream)
    upstream.seen = []
    threading.Thread(target=upstream.serve_forever, daemon=True).start()
    base_url = f'http://127.0.0.1:{upstream_port}'
    shared_id = credential_id('synthetic-shared', base_url)
    private_id = credential_id('synthetic-private', base_url)
    with tempfile.TemporaryDirectory(prefix='hub-workers-e2e-') as directory:
        root = Path(directory)
        hub, home = root / 'hub', root / 'home'
        for folder in (hub, home / '.cli-proxy-api', root / 'auth', root / 'plugins'):
            folder.mkdir(parents=True)
        (home / '.cli-proxy-api' / 'management-key').write_text(MANAGEMENT + '\n')
        shutil.copy2(ROUTER, root / 'plugins' / ROUTER.name)
        (hub / 'hub.json').write_text(json.dumps({'hubUrl': 'https://hub.example.com'}))
        (hub / 'gateway-users.json').write_text(json.dumps({'users': [
            {'name': 'sam', 'email': 'sam@example.org', 'role': 'admin', 'owner': True, 'enabled': True,
             'keyHash': hashlib.sha256(MEMBER_KEY.encode()).hexdigest()}]}))
        # sam shares one account with the team and keeps one personal.
        (hub / 'account-ownership.json').write_text(json.dumps({'version': 1, 'accounts': {
            shared_id: {'owner': 'sam', 'visibility': 'team'}, private_id: {'owner': 'sam', 'visibility': 'personal'}}}))
        config = root / 'config.yaml'
        config.write_text(f'''config-version: 8
server:
  host: "127.0.0.1"
  port: {proxy_port}
  commercial-mode: true
management:
  secret-key: "{MANAGEMENT}"
access:
  api-keys: ["{MEMBER_KEY}"]
oauth:
  auth-dir: "{root}/auth"
api-keys:
  codex:
    - name: "mock"
      base-url: "{base_url}"
      models:
        - name: "gpt-6.1-sol"
      keys:
        - api-key: "synthetic-shared"
        - api-key: "synthetic-private"
plugins:
  enabled: true
  dir: "{root}/plugins"
  configs:
    key-router:
      enabled: true
      usage-file: "{root}/routing-usage.json"
      users:
        - name: "sam"
          api-keys: ["{MEMBER_KEY}"]
          primary: ["id={shared_id}", "id={private_id}"]
''')
        env = {**os.environ, 'HOME': str(home), 'HUB_GATEWAY_DIR': str(hub), 'HUB_GATEWAY_PORT': str(gateway_port),
               'HUB_BACKEND_PORT': str(proxy_port)}
        log = (root / 'server.log').open('w+')
        proxy = subprocess.Popen([str(PROXY), '-config', str(config), '-local-model'], stdout=log, stderr=log)
        gateway = subprocess.Popen([NODE, str(BASE / 'team-gateway.cjs')], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

        def cli(*args, ok=True):
            done = subprocess.run([NODE, str(BASE / 'workers/hub-workers.cjs'), *args], env=env, capture_output=True, text=True, timeout=60)
            assert (done.returncode == 0) == ok, (args, done.stdout, done.stderr)
            return done.stdout + done.stderr

        def management(method, path, payload=None):
            req = urllib.request.Request(f'http://127.0.0.1:{proxy_port}/v0/management/{path}', method=method,
                                         data=json.dumps(payload).encode() if payload is not None else None,
                                         headers={'Authorization': 'Bearer ' + MANAGEMENT, 'Content-Type': 'application/json'})
            with urllib.request.urlopen(req, timeout=10) as reply:
                return json.load(reply)

        model = {'model': 'gpt-6.1-sol', 'input': 'synthetic test'}

        def ask(key, session):
            """One model request through the gateway; returns (status, upstream credentials used)."""
            upstream.seen.clear()
            status, _ = call(gateway_port, '/v1/responses', key, model, headers={'Session-Id': session})
            return status, list(upstream.seen)

        try:
            for _ in range(150):
                assert proxy.poll() is None, 'synthetic proxy terminated during startup'
                try:
                    status, body = call(gateway_port, '/v1/models', MEMBER_KEY)
                    ready = b'file watcher started for config and auth directory changes' in (root / 'server.log').read_bytes()
                    if status == 200 and b'gpt-6.1-sol' in body and ready:
                        break
                except (OSError, urllib.error.URLError):
                    pass
                time.sleep(.1)
            else:
                raise RuntimeError('synthetic hub did not become ready')

            # Before setup there is no pool: nothing can be issued, nothing routes.
            assert 'has not been set up' in cli('status', ok=False)
            admin_key = re.search(r'hubwadm_[A-Za-z0-9_-]{43}', cli('admin-key', 'create', 'ops')).group(0)
            status, body = call(gateway_port, '/workers/v1/keys', admin_key, {'name': 'too-early'})
            assert status == 503, (status, body)

            # init registers the pool with the real proxy and router: shared account only.
            out = cli('init')
            assert 'Worker pool created.' in out and '1 shared account' in out, out
            pool_key = (hub / 'worker-data' / 'pool.key').read_text().strip()
            assert (hub / 'worker-data' / 'pool.key').stat().st_mode & 0o777 == 0o600
            router = management('GET', 'plugins/key-router/config')
            pool = [u for u in router['users'] if u['name'] == 'workers']
            assert len(pool) == 1 and pool[0]['primary'] == ['id=' + shared_id] and pool[0]['api-keys'] == [pool_key], pool
            assert pool_key in management('GET', 'api-keys')['api-keys']
            out = cli('status')
            assert 'Worker pool is ready.' in out and shared_id in out and private_id not in out, out
            assert 'already set up' in cli('init')
            time.sleep(.5)

            # An admin key issues a worker key over the API.
            status, body = call(gateway_port, '/workers/v1/keys', admin_key, {'name': 'nightly-batch'})
            assert status == 201, (status, body)
            created = json.loads(body)
            worker_key, worker_id = created['key'], created['worker']['id']
            assert pool_key not in body.decode() and worker_key.startswith('hubw_')

            # The worker reaches a model, always on the shared account, never the personal one.
            for attempt in range(8):
                status, used = ask(worker_key, f'job-{attempt}')
                if status != 200 or not used:
                    log.flush(); log.seek(0)
                    print('Synthetic proxy diagnostics:', log.read()[-4000:])
                assert status == 200 and used and all(value == 'Bearer synthetic-shared' for value in used), (attempt, status, used)
            # The worker key means nothing to the proxy itself; only the gateway knows it.
            upstream.seen.clear()
            assert call(proxy_port, '/v1/responses', worker_key, model)[0] in (401, 403)
            assert not upstream.seen
            # The member still works, with their own accounts.
            status, used = ask(MEMBER_KEY, 'member-thread')
            assert status == 200 and used and all(value in ('Bearer synthetic-shared', 'Bearer synthetic-private') for value in used), used

            # Disable cuts the worker off; enable restores it.
            status, body = call(gateway_port, f'/workers/v1/keys/{worker_id}/disable', admin_key, method='POST')
            assert status == 200 and json.loads(body)['worker']['status'] == 'disabled', (status, body)
            assert ask(worker_key, 'job-disabled') == (401, [])
            status, body = call(gateway_port, f'/workers/v1/keys/{worker_id}/enable', admin_key, method='POST')
            assert status == 200 and json.loads(body)['worker']['status'] == 'active', (status, body)
            status, used = ask(worker_key, 'job-enabled')
            assert status == 200 and used == ['Bearer synthetic-shared'], (status, used)
            status, body = call(gateway_port, '/workers/v1/keys', admin_key)
            listed = json.loads(body)['workers']
            assert [w['name'] for w in listed] == ['nightly-batch'] and listed[0]['usage']['day']['requests'] >= 9 and listed[0]['lastUsedAt'], listed

            # If the router loses the pool, workers fail closed rather than borrowing anyone's account.
            router = management('GET', 'plugins/key-router/config')
            management('PATCH', 'plugins/key-router/config', {'users': [u for u in router['users'] if u['name'] != 'workers']})
            time.sleep(.5)
            status, used = ask(worker_key, 'job-unrouted')
            assert status != 200 and not used, (status, used)
            assert 'not ready' in cli('status', ok=False)
            assert 'Worker pool repaired.' in cli('init')
            assert fresh_key(hub) == pool_key
            time.sleep(.5)
            status, used = ask(worker_key, 'job-repaired')
            assert status == 200 and used == ['Bearer synthetic-shared'], (status, used)

            # When the owner takes the shared account back, the pool has nothing left to use.
            router = management('GET', 'plugins/key-router/config')
            for user in router['users']:
                if user['name'] == 'workers':
                    user['primary'] = []
            management('PATCH', 'plugins/key-router/config', {'users': router['users']})
            time.sleep(.5)
            status, used = ask(worker_key, 'job-no-accounts')
            assert status != 200 and not used, (status, used)
            assert 'no accounts' in cli('status')
            assert '1 shared account' in cli('sync-accounts')
            time.sleep(.5)
            status, used = ask(worker_key, 'job-resynced')
            assert status == 200 and used == ['Bearer synthetic-shared'], (status, used)

            # Deleting the key ends it for good.
            status, body = call(gateway_port, f'/workers/v1/keys/{worker_id}', admin_key, method='DELETE')
            assert status == 200, (status, body)
            assert ask(worker_key, 'job-deleted') == (401, [])
            print('PASS: worker pool setup and repair on the real proxy and router, admin API key issuance, shared-account-only '
                  'routing, disable/enable/delete, and fail-closed behavior without a pool or accounts')
        finally:
            for proc in (gateway, proxy):
                proc.terminate()
            for proc in (gateway, proxy):
                proc.wait(timeout=10)
            upstream.shutdown()


def fresh_key(hub):
    return (hub / 'worker-data' / 'pool.key').read_text().strip()


if __name__ == '__main__':
    main()
