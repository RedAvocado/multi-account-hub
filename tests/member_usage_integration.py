#!/usr/bin/env python3
"""Check member attribution in the real gateway using only loopback and synthetic data."""
import base64
import gzip
import hashlib
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import tempfile
import threading
import time

ROOT = Path(__file__).resolve().parents[1]
NODE = shutil.which('node') or 'node'
LOCAL = '127.0.0.1'
MEMBERS = ['alice', 'bob', 'casey']
KEYS = [os.urandom(32).hex() for _ in MEMBERS]
DEVICE = os.urandom(32).hex()


def encode(value):
    return json.dumps(value, separators=(',', ':')).encode()


def completed(usage):
    return encode({'type': 'response.completed', 'response': {'usage': usage} if usage else {}})


WS_USAGE = {'input_tokens': 100, 'output_tokens': 5, 'total_tokens': 105,
            'input_tokens_details': {'cached_tokens': 20}}
HTTP_USAGE = {'input_tokens': 41, 'output_tokens': 8, 'total_tokens': 49,
              'input_tokens_details': {'cached_tokens': 16}}
GZIP_USAGE = {'input_tokens': 77, 'output_tokens': 10, 'total_tokens': 87,
              'input_tokens_details': {'cached_tokens': 23}}
WS_REQUESTS = [encode({'type': 'response.create', 'model': 'gpt-5.4', 'input': 'test-' + str(i)})
               for i in range(4)]
WS_RESULTS = [completed(WS_USAGE)] * 3 + [completed(None)]
# The proxy synthesizes this acknowledgment locally, before the first real turn.
WS_REQUESTS.append(encode({'type': 'response.create', 'model': 'gpt-5.4', 'generate': False}))
WS_RESULTS.append(encode({'type': 'response.completed', 'sequence_number': 1, 'response': {
    'id': 'resp_prewarm_6a2f8bd0-d3df-45c2-8c67-f22cc4ddaf36', 'object': 'response',
    'status': 'completed', 'background': False, 'error': None, 'output': [],
    'usage': {'input_tokens': 0, 'input_tokens_details': {'cached_tokens': 0},
              'output_tokens': 0, 'output_tokens_details': {'reasoning_tokens': 0}, 'total_tokens': 0}}}))
HTTP_REQUESTS = [encode({'model': 'gpt-5.4', 'stream': True, 'input': 'http-' + str(i)}) for i in range(3)]
SSE_RESULTS = [b'event: response.completed\ndata: ' + completed(usage) + b'\n\n'
               for usage in (HTTP_USAGE, None, GZIP_USAGE)]
SSE_RESULTS[2] = gzip.compress(SSE_RESULTS[2], mtime=0)


def response_frames(i):
    body = WS_RESULTS[i]
    # The second message crosses a WS continuation boundary inside the usage object.
    if i == 1:
        return bytes([0x01, 91]) + body[:91] + bytes([0x80, len(body) - 91]) + body[91:]
    size = bytes([len(body)]) if len(body) < 126 else b'\x7e' + len(body).to_bytes(2, 'big')
    return b'\x81' + size + body


class Provider(BaseHTTPRequestHandler):
    def do_GET(self):
        nonce = self.headers['Sec-WebSocket-Key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
        self.send_response(101)
        self.send_header('Connection', 'Upgrade')
        self.send_header('Upgrade', 'websocket')
        self.send_header('Sec-WebSocket-Accept', base64.b64encode(hashlib.sha1(nonce.encode()).digest()).decode())
        self.end_headers()
        self.close_connection = True
        self.connection.settimeout(5)
        self.connection.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        turns = {'Bearer ' + KEYS[0]: range(3), 'Bearer ' + KEYS[2]: [4, 3]}
        assert self.headers['Authorization'] in turns
        for i in turns[self.headers['Authorization']]:
            header = self.rfile.read(2)
            assert header == bytes([0x81, 128 + len(WS_REQUESTS[i])])
            mask = self.rfile.read(4)
            body = self.rfile.read(len(WS_REQUESTS[i]))
            assert bytes(x ^ mask[j % 4] for j, x in enumerate(body)) == WS_REQUESTS[i]
            wire = response_frames(i)
            # Both a single write and small pieces, including a split length field.
            if i == 0:
                self.wfile.write(wire)
            else:
                for part in (wire[:1], wire[1:3], wire[3:79], wire[79:]):
                    self.wfile.write(part)
                    time.sleep(.005)

    def do_POST(self):
        body = self.rfile.read(int(self.headers['Content-Length']))
        assert self.headers['Authorization'] == 'Bearer ' + KEYS[1]
        i = HTTP_REQUESTS.index(body)
        result = SSE_RESULTS[i]
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream; charset=utf-8')
        if i == 2:
            self.send_header('Content-Encoding', 'gzip')
        self.send_header('Content-Length', str(len(result)))
        self.end_headers()
        self.wfile.write(result[:105])
        time.sleep(.005)
        self.wfile.write(result[105:])

    def log_message(self, *args):
        pass


def sse(port, i):
    client = http.client.HTTPConnection(LOCAL, port, timeout=4)
    try:
        # A device and a member key must resolve to the same member, including for gzip.
        key = DEVICE if i == 2 else KEYS[1]
        client.request('POST', '/v1/responses', HTTP_REQUESTS[i], {
            'Authorization': 'Bearer ' + key, 'Content-Type': 'application/json',
            'Accept-Encoding': 'gzip' if i == 2 else 'identity'})
        response = client.getresponse()
        assert response.getheader('Content-Encoding') == ('gzip' if i == 2 else None)
        assert response.status == 200 and response.read() == SSE_RESULTS[i]
    finally:
        client.close()


def websocket(port, key, turns):
    with socket.create_connection((LOCAL, port), timeout=4) as sock, sock.makefile('rb') as reader:
        nonce = base64.b64encode(os.urandom(16)).decode()
        sock.sendall((f'GET /v1/responses HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {key}\r\n'
                      f'Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\n'
                      f'Sec-WebSocket-Key: {nonce}\r\n\r\n').encode())
        assert b' 101 ' in reader.readline()
        http.client.parse_headers(reader)
        for i in turns:
            body, mask = WS_REQUESTS[i], os.urandom(4)
            sock.sendall(bytes([0x81, len(body) | 128]) + mask + bytes(x ^ mask[j % 4] for j, x in enumerate(body)))
            wire = response_frames(i)
            assert reader.read(len(wire)) == wire
            if i == 0:
                sse(port, 0)  # Interleave another member's traffic while the socket stays open.
        assert reader.read(1) == b''  # Provider closed. No extra turn on disconnect.


def exercise(backend, env):
    with socket.socket() as probe:
        probe.bind((LOCAL, 0))
        port = probe.getsockname()[1]
    service_env = dict(env, HUB_GATEWAY_PORT=str(port), HUB_BACKEND_PORT=str(backend.server_port))
    with subprocess.Popen([NODE, 'team-gateway.cjs'], cwd=ROOT, env=service_env,
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) as gateway:
        try:
            for _ in range(100):
                if gateway.poll() is not None:
                    raise RuntimeError('gateway exited during startup')
                try:
                    with socket.create_connection((LOCAL, port), timeout=.2):
                        break
                except OSError:
                    time.sleep(.05)
            else:
                raise RuntimeError('gateway did not start')
            websocket(port, KEYS[0], range(3))
            websocket(port, KEYS[2], [4, 3])
            sse(port, 2)
            sse(port, 1)
            time.sleep(.25)  # Async gzip observation can finish after the client gets its last byte.
        finally:
            gateway.terminate()
            try:
                gateway.wait(timeout=6)
            except subprocess.TimeoutExpired:
                gateway.kill()
                raise
        assert gateway.returncode == 0


def verify(directory, env):
    # Read through the portal's own summary code in a fresh process after shutdown.
    reader = """
      const directory = process.env.HUB_GATEWAY_DIR;
      const activity = require('./portal/activity-usage-service.cjs').createActivityUsage({directory});
      const tokens = require('./portal/member-token-ledger.cjs').createMemberTokenLedger({directory});
      const users = JSON.parse(require('node:fs').readFileSync(directory+'/gateway-users.json')).users;
      console.log(JSON.stringify(users.map(u => {
        const a = activity.getForUser(u).windows.day, t = tokens.getForUser(u).day;
        return [a.requests, a.requestBytes, a.responseBytes, t.inputTokens, t.outputTokens,
                t.cachedTokens, t.totalTokens, t.usageSamples, t.eligibleRequests];
      })));
    """
    rows = json.loads(subprocess.check_output([NODE, '-e', reader], cwd=ROOT, env=env, timeout=5))
    assert rows == [
        [3, sum(map(len, WS_REQUESTS[:3])), sum(map(len, WS_RESULTS[:3])), 300, 15, 60, 315, 3, 3],
        [3, sum(map(len, HTTP_REQUESTS)), sum(map(len, SSE_RESULTS)), 118, 18, 39, 136, 2, 3],
        [2, sum(map(len, WS_REQUESTS[3:])), sum(map(len, WS_RESULTS[3:])), 0, 0, 0, 0, 0, 1],
    ], rows
    for file in ('member-usage.json', 'member-tokens.json'):
        raw = (directory / file).read_bytes()
        assert not any(s.encode() in raw for s in KEYS + MEMBERS + [DEVICE, '@example.org', 'test-', 'http-'])
    print('PASS: 3 members, 1 prewarm, 4 WebSocket turns, 3 HTTP streams (1 gzip), 5 usage samples, 451 tokens')


def main():
    with tempfile.TemporaryDirectory(prefix='hub-member-test-') as tmp, ThreadingHTTPServer((LOCAL, 0), Provider) as backend:
        directory = Path(tmp)
        users = [{'name': name, 'email': name + '@example.org', 'enabled': True,
                  'keyHash': hashlib.sha256(key.encode()).hexdigest()} for name, key in zip(MEMBERS, KEYS)]
        (directory / 'gateway-users.json').write_bytes(encode({'users': users}))
        (directory / 'hub.json').write_bytes(encode({'hubUrl': 'https://hub.example.org'}))
        (directory / 'team-keys').mkdir()
        (directory / 'team-keys' / 'bob.key').write_text(KEYS[1])
        (directory / 'devices').mkdir()
        device = directory / 'devices' / (hashlib.sha256(DEVICE.encode()).hexdigest() + '.json')
        device.write_bytes(encode({'name': 'bob', 'email': 'bob@example.org', 'enabled': True}))
        env = {'HOME': tmp, 'HUB_GATEWAY_DIR': tmp, 'PATH': os.environ['PATH'],
               **{flag: os.environ.get(flag, '1') for flag in
                  ('HUB_RUST_INSPECTOR', 'HUB_MEMBER_BACKGROUND', 'HUB_WS_USAGE')}}
        threading.Thread(target=backend.serve_forever, daemon=True).start()
        try:
            exercise(backend, env)
        finally:
            backend.shutdown()
        verify(directory, env)


if __name__ == '__main__':
    main()
