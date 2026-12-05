'use strict';

// Lets a server hand over to its replacement without dropping requests.
//
// Under the supervisor (hub-supervisor.cjs) a new copy of the service starts
// alongside the old one and takes every new connection. The old copy is then
// told to drain: it stops accepting connections, finishes the requests it is
// already serving, asks clients to reconnect, and exits once nothing is left.
// Run on its own (no supervisor), this does nothing.
const DEFAULT_DEADLINE_MS = 2 * 60 * 60 * 1000;
const DEFAULT_IDLE_MS = 5 * 60 * 1000;

// Answer this request, then close its connection, so the client's next
// request opens a new connection and reaches the replacement.
function closeAfterResponse(res) {
  const writeHead = res.writeHead;
  res.writeHead = function (statusCode, ...args) {
    const headers = args.length ? args[args.length - 1] : null;
    if (Array.isArray(headers)) {
      for (let index = headers.length - 2; index >= 0; index -= 2) {
        if (String(headers[index]).toLowerCase() === 'connection') headers.splice(index, 2);
      }
    } else if (headers && typeof headers === 'object') {
      for (const name of Object.keys(headers)) if (name.toLowerCase() === 'connection') delete headers[name];
    }
    if (!this.headersSent) this.setHeader('Connection', 'close');
    return writeHead.call(this, statusCode, ...args);
  };
  if (!res.headersSent) res.setHeader('Connection', 'close');
}

function installGracefulDrain(server, {beforeExit, exit = code => process.exit(code), now = Date.now} = {}) {
  const sockets = new Map(); // socket -> {upgraded, bytes, changedAt}
  let draining = false, timer = null;
  server.on('connection', socket => {
    sockets.set(socket, {upgraded: false, bytes: -1, changedAt: now()});
    socket.once('close', () => sockets.delete(socket));
  });
  // Run first, before the service's own handlers write any headers.
  server.prependListener('request', (req, res) => { if (draining) closeAfterResponse(res); });
  server.prependListener('upgrade', (req, socket) => { const state = sockets.get(socket); if (state) state.upgraded = true; });

  function finish() {
    if (timer) clearInterval(timer);
    for (const socket of sockets.keys()) socket.destroy();
    try { beforeExit?.(); } catch (_) {}
    exit(0);
  }

  // deadlineMs: the longest a request may keep the old copy alive.
  // idleMs: a WebSocket session silent this long is between turns and is
  // closed, so its client reconnects to the replacement.
  function drain({deadlineMs = DEFAULT_DEADLINE_MS, idleMs = DEFAULT_IDLE_MS} = {}) {
    if (draining) return;
    draining = true;
    const started = now();
    try { server.close(); } catch (_) {}
    const tick = () => {
      try { server.closeIdleConnections(); } catch (_) {}
      const current = now();
      for (const [socket, state] of sockets) {
        const bytes = socket.bytesRead + socket.bytesWritten;
        if (bytes !== state.bytes) { state.bytes = bytes; state.changedAt = current; }
        else if (state.upgraded && current - state.changedAt >= idleMs) socket.destroy();
      }
      if (!sockets.size || current - started >= deadlineMs) finish();
    };
    timer = setInterval(tick, 250);
    tick();
  }

  if (typeof process.send === 'function') {
    process.on('message', message => {
      if (message && message.hub === 'drain') {
        drain({deadlineMs: Number(message.deadlineMs) > 0 ? Number(message.deadlineMs) : undefined,
          idleMs: Number(message.idleMs) > 0 ? Number(message.idleMs) : undefined});
      }
    });
  }
  return {drain, isDraining: () => draining, connections: () => sockets.size};
}

module.exports = {installGracefulDrain, closeAfterResponse};
