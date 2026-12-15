'use strict';

// Passive, bounded-memory metadata inspectors for model requests.
// Prompts, responses, headers and credentials are never buffered or stored.

const zlib = require('node:zlib');
const {parseErrorReason} = require('./error-reason.cjs');
const GEMINI_PATH = /^\/v1beta\/models\/(gemini-[A-Za-z0-9._-]{1,120}):(generateContent|streamGenerateContent|countTokens)$/;
const VALID_MODEL = /^[A-Za-z0-9._:/-]{1,120}$/;
const MAX_DEFLATE_BYTES = 256 * 1024;
const DEFLATE_TAIL = Buffer.from([0x00, 0x00, 0xff, 0xff]);

function sanitizeModel(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return VALID_MODEL.test(trimmed) ? trimmed : null;
}

function inferProvider(pathname, model) {
  const lowerModel = typeof model === 'string' ? model.toLowerCase() : '';
  if (lowerModel.startsWith('claude-') || pathname === '/v1/messages' || pathname === '/v1/messages/count_tokens') return 'claude';
  if (lowerModel.startsWith('gemini-') || GEMINI_PATH.test(pathname || '')) return 'antigravity';
  if (lowerModel.startsWith('grok-')) return 'xai';
  if (lowerModel.startsWith('gpt-') || lowerModel.startsWith('o1') || lowerModel.startsWith('o3') ||
      lowerModel.startsWith('o4') || lowerModel.includes('codex') ||
      pathname === '/v1/responses' || pathname === '/v1/responses/compact') return 'codex';
  return 'other';
}

function inferRequestMeta(reqUrl, bodyModel, bodyStream) {
  let pathname = '';
  try { pathname = new URL(reqUrl, 'http://localhost').pathname; } catch (_) {}
  const gemini = GEMINI_PATH.exec(pathname);
  if (gemini) {
    const model = sanitizeModel(gemini[1]) || 'gemini-unknown';
    const action = gemini[2];
    return {
      provider: 'antigravity',
      model,
      operation: action === 'countTokens' ? 'count_tokens' : 'inference',
      stream: action === 'streamGenerateContent',
    };
  }
  if (pathname === '/v1/messages/count_tokens') {
    const model = sanitizeModel(bodyModel) || 'claude-unknown';
    return {provider: inferProvider(pathname, model), model, operation: 'count_tokens', stream: false};
  }
  const model = sanitizeModel(bodyModel);
  const provider = inferProvider(pathname, model);
  return {
    provider,
    model: model || `${provider === 'antigravity' ? 'gemini' : provider}-unknown`,
    operation: pathname === '/v1/responses/compact' ? 'compact' : 'inference',
    stream: typeof bodyStream === 'boolean' ? bodyStream : null,
  };
}

// Byte-level streaming extractor for top-level JSON string/boolean fields.
// Uses O(1) memory regardless of body size and never retains prompt content.
function createJsonFieldInspector(keys = ['model', 'stream']) {
  const wanted = new Set(keys);
  const found = Object.create(null);
  let remaining = wanted.size;
  let done = remaining === 0;
  let depth = 0;
  let inString = false;
  let escape = false;
  // Phases at depth === 1:
  // 0: wait open '{', 1: expect key or '}', 2: reading key, 3: after key (expect ':'),
  // 4: expect value, 5: reading string value, 6: reading primitive value,
  // 7: expect comma or '}', 8: skipping string value, 9: skipping primitive value
  let phase = 0;
  let currentKey = '';
  let capture = '';
  let captureOverflow = false;

  const isSpace = byte => byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;

  function commit(key, value) {
    if (!Object.hasOwn(found, key) && wanted.has(key)) {
      found[key] = value;
      remaining--;
      if (remaining <= 0) done = true;
    }
  }

  function finishPrimitive() {
    if (phase === 6 && !captureOverflow) {
      if (capture === 'true') commit(currentKey, true);
      else if (capture === 'false') commit(currentKey, false);
    }
    capture = '';
    captureOverflow = false;
  }

  function feed(chunk) {
    if (done || !chunk || !chunk.length) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    for (let i = 0; i < buf.length; i++) {
      if (done) return;
      const byte = buf[i];
      if (inString) {
        if (escape) {
          escape = false;
          if ((phase === 2 || phase === 5) && !captureOverflow) {
            // Only keep plain printable escapes for identifiers; otherwise drop.
            if (byte === 0x22 || byte === 0x5c || byte === 0x2f) {
              if (capture.length < (phase === 2 ? 32 : 128)) capture += String.fromCharCode(byte);
              else captureOverflow = true;
            } else {
              captureOverflow = true;
            }
          }
          continue;
        }
        if (byte === 0x5c) { escape = true; continue; }
        if (byte === 0x22) {
          inString = false;
          if (depth === 1) {
            if (phase === 2) {
              currentKey = captureOverflow ? '' : capture;
              capture = ''; captureOverflow = false;
              phase = 3;
            } else if (phase === 5) {
              if (!captureOverflow) commit(currentKey, capture);
              capture = ''; captureOverflow = false;
              phase = 7;
            } else if (phase === 8) {
              phase = 7;
            }
          }
          continue;
        }
        if (depth === 1 && (phase === 2 || phase === 5) && !captureOverflow) {
          const limit = phase === 2 ? 32 : 128;
          if (byte >= 0x20 && byte <= 0x7e && capture.length < limit) capture += String.fromCharCode(byte);
          else captureOverflow = true;
        }
        continue;
      }

      if (phase === 0) {
        if (isSpace(byte)) continue;
        if (byte === 0x7b) { depth = 1; phase = 1; continue; }
        done = true; return;
      }

      if (depth > 1) {
        if (byte === 0x22) { inString = true; continue; }
        if (byte === 0x7b || byte === 0x5b) { depth++; continue; }
        if (byte === 0x7d || byte === 0x5d) {
          depth--;
          if (depth === 1) phase = 7;
        }
        continue;
      }

      // depth === 1 outside strings
      if (phase === 6 || phase === 9) {
        if (byte === 0x2c) { finishPrimitive(); phase = 1; continue; }
        if (byte === 0x7d) { finishPrimitive(); depth = 0; done = true; return; }
        if (isSpace(byte)) { finishPrimitive(); phase = 7; continue; }
        if (phase === 6 && !captureOverflow) {
          if (capture.length < 8 && byte >= 0x20 && byte <= 0x7e) capture += String.fromCharCode(byte);
          else captureOverflow = true;
        }
        continue;
      }

      if (isSpace(byte)) continue;

      if (phase === 1) {
        if (byte === 0x22) { inString = true; phase = 2; capture = ''; captureOverflow = false; continue; }
        if (byte === 0x7d) { depth = 0; done = true; return; }
        done = true; return;
      }
      if (phase === 3) {
        if (byte === 0x3a) { phase = 4; continue; }
        done = true; return;
      }
      if (phase === 4) {
        const want = wanted.has(currentKey) && !Object.hasOwn(found, currentKey);
        if (byte === 0x22) {
          inString = true;
          phase = want ? 5 : 8;
          capture = ''; captureOverflow = false;
          continue;
        }
        if (byte === 0x7b || byte === 0x5b) { depth++; phase = 7; continue; }
        if (want && (byte === 0x74 || byte === 0x66)) {
          phase = 6; capture = String.fromCharCode(byte); captureOverflow = false;
          continue;
        }
        phase = 9;
        continue;
      }
      if (phase === 7) {
        if (byte === 0x2c) { phase = 1; continue; }
        if (byte === 0x7d) { depth = 0; done = true; return; }
        done = true; return;
      }
    }
  }

  return {
    feed,
    result() { return {...found}; },
    get done() { return done; },
  };
}

// Passive RFC 6455 frame observer. Extracts only metadata for text messages
// without buffering full payloads or modifying the underlying byte stream.
function createWsFrameParser({onMessage}) {
  let state = 0; // 0: header2, 1: len16, 2: len64, 3: mask4, 4: payload
  let fin = false, rsv1 = false, opcode = 0, masked = false;
  let headerBytes = [], headerNeed = 2;
  let maskKey = [0, 0, 0, 0];
  let payloadRemaining = 0, maskOffset = 0;
  let msgActive = false, msgText = false, msgCompressed = false;
  let msgBytes = 0;
  let inspector = null;
  let previewBuf = '';
  let compressedChunks = null;
  let compressedBytes = 0;
  let broken = false;

  function startPayload() {
    if (opcode === 0x1) {
      msgActive = true;
      msgText = true;
      msgCompressed = rsv1;
      msgBytes = 0;
      previewBuf = '';
      compressedChunks = msgCompressed ? [] : null;
      compressedBytes = 0;
      inspector = msgCompressed ? null : createJsonFieldInspector(['type', 'model']);
    } else if (opcode === 0x2) {
      msgActive = true; msgText = false; msgCompressed = rsv1; msgBytes = 0; inspector = null; previewBuf = ''; compressedChunks = null; compressedBytes = 0;
    } else if (opcode >= 0x8) {
      // Control frame (ping/pong/close): interleaved without disturbing fragmented data message.
    }
    if (payloadRemaining === 0) finishFrame();
    else state = 4;
  }

  function finishFrame() {
    if (opcode < 0x8 && fin && msgActive) {
      if (msgText && !msgCompressed && inspector) {
        const fields = inspector.result();
        try { onMessage({fields, bytes: msgBytes, preview: previewBuf}); } catch (_) {}
      } else if (msgText && msgCompressed && compressedChunks && compressedBytes > 0 && compressedBytes <= MAX_DEFLATE_BYTES) {
        try {
          // RFC 7692 messages end in a sync flush, not a final block, so
          // inflate must not demand end-of-stream or every message throws.
          const raw = zlib.inflateRawSync(Buffer.concat([...compressedChunks, DEFLATE_TAIL]), {maxOutputLength: MAX_DEFLATE_BYTES * 2, finishFlush: zlib.constants.Z_SYNC_FLUSH});
          const decInspector = createJsonFieldInspector(['type', 'model']);
          decInspector.feed(raw);
          onMessage({fields: decInspector.result(), bytes: raw.length, preview: raw.subarray(0, 512).toString('utf8')});
        } catch (_) { /* Context-takeover or malformed compressed frame: skip safely. */ }
      }
      msgActive = false; msgText = false; msgCompressed = false; msgBytes = 0; inspector = null; previewBuf = ''; compressedChunks = null; compressedBytes = 0;
    }
    state = 0; headerBytes = []; headerNeed = 2;
  }

  function feed(chunk) {
    if (broken || !chunk || !chunk.length) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let offset = 0;
    while (offset < buf.length && !broken) {
      if (state === 0) {
        headerBytes.push(buf[offset++]);
        if (headerBytes.length < 2) continue;
        const b0 = headerBytes[0], b1 = headerBytes[1];
        fin = (b0 & 0x80) !== 0;
        rsv1 = (b0 & 0x40) !== 0;
        if ((b0 & 0x30) !== 0) { broken = true; return; }
        opcode = b0 & 0x0f;
        masked = (b1 & 0x80) !== 0;
        const len7 = b1 & 0x7f;
        maskOffset = 0;
        if (len7 < 126) {
          payloadRemaining = len7;
          if (masked) { state = 3; headerBytes = []; headerNeed = 4; }
          else startPayload();
        } else if (len7 === 126) {
          state = 1; headerBytes = []; headerNeed = 2;
        } else {
          state = 2; headerBytes = []; headerNeed = 8;
        }
      } else if (state === 1) {
        headerBytes.push(buf[offset++]);
        if (headerBytes.length < 2) continue;
        payloadRemaining = (headerBytes[0] << 8) | headerBytes[1];
        if (masked) { state = 3; headerBytes = []; headerNeed = 4; }
        else startPayload();
      } else if (state === 2) {
        headerBytes.push(buf[offset++]);
        if (headerBytes.length < 8) continue;
        const hi = (headerBytes[0] * 16777216) + ((headerBytes[1] << 16) | (headerBytes[2] << 8) | headerBytes[3]);
        const lo = (headerBytes[4] * 16777216) + ((headerBytes[5] << 16) | (headerBytes[6] << 8) | headerBytes[7]);
        const len = hi * 4294967296 + lo;
        if (!Number.isSafeInteger(len) || len < 0) { broken = true; return; }
        payloadRemaining = len;
        if (masked) { state = 3; headerBytes = []; headerNeed = 4; }
        else startPayload();
      } else if (state === 3) {
        headerBytes.push(buf[offset++]);
        if (headerBytes.length < 4) continue;
        maskKey = [headerBytes[0], headerBytes[1], headerBytes[2], headerBytes[3]];
        startPayload();
      } else if (state === 4) {
        const take = Math.min(payloadRemaining, buf.length - offset);
        if (opcode < 0x8 && msgActive && msgText) {
          msgBytes += take;
          if (msgCompressed) {
            if (compressedChunks && compressedBytes + take <= MAX_DEFLATE_BYTES) {
              let slice;
              if (masked) {
                slice = Buffer.allocUnsafe(take);
                for (let i = 0; i < take; i++) slice[i] = buf[offset + i] ^ maskKey[(maskOffset + i) & 3];
              } else {
                slice = Buffer.from(buf.subarray(offset, offset + take));
              }
              compressedChunks.push(slice);
              compressedBytes += take;
            } else {
              compressedChunks = null;
            }
          } else {
            const needInspect = inspector && !inspector.done;
            const needPreview = previewBuf.length < 512;
            if (needInspect || needPreview) {
              let slice;
              if (masked) {
                slice = Buffer.allocUnsafe(take);
                for (let i = 0; i < take; i++) slice[i] = buf[offset + i] ^ maskKey[(maskOffset + i) & 3];
              } else {
                slice = buf.subarray(offset, offset + take);
              }
              if (needInspect) inspector.feed(slice);
              if (needPreview) {
                const room = 512 - previewBuf.length;
                previewBuf += slice.subarray(0, room).toString('utf8');
              }
            }
          }
        }
        offset += take;
        maskOffset = (maskOffset + take) & 3;
        payloadRemaining -= take;
        if (payloadRemaining === 0) finishFrame();
      }
    }
  }

  return {feed};
}

const WS_HANDSHAKE_EVENTS = new Set(['response.created', 'response.in_progress']);
const WS_TERMINAL_OK = new Set(['response.completed', 'response.done', 'response.incomplete']);
const WS_TERMINAL_ERR = new Set(['response.failed', 'error']);

function createWsResponsesInspector({onTurnStart, onTurnFirstToken, onTurnEnd} = {}) {
  let activeTurn = null;
  let lastModel = null;

  const clientParser = createWsFrameParser({
    onMessage({fields, bytes}) {
      if (fields.model) lastModel = sanitizeModel(fields.model) || lastModel;
      if (fields.type !== 'response.create') return;
      if (activeTurn) {
        try { onTurnEnd?.({...activeTurn, statusCode: 499, rateLimited: false, aborted: true}); } catch (_) {}
      }
      const model = sanitizeModel(fields.model) || lastModel || 'codex-unknown';
      const provider = inferProvider('/v1/responses', model);
      activeTurn = {provider, model, requestBytes: bytes, responseBytes: 0, sawFirstToken: false};
      try { onTurnStart?.(activeTurn); } catch (_) {}
    },
  });

  const serverParser = createWsFrameParser({
    onMessage({fields, bytes, preview}) {
      if (!activeTurn) return;
      activeTurn.responseBytes += bytes;
      const type = fields.type;
      if (!type) return;
      if (!activeTurn.sawFirstToken && !WS_HANDSHAKE_EVENTS.has(type)) {
        activeTurn.sawFirstToken = true;
        try { onTurnFirstToken?.(activeTurn); } catch (_) {}
      }
      if (WS_TERMINAL_OK.has(type)) {
        const finished = activeTurn;
        activeTurn = null;
        try { onTurnEnd?.({...finished, statusCode: 200, rateLimited: false, aborted: false}); } catch (_) {}
      } else if (WS_TERMINAL_ERR.has(type)) {
        const finished = activeTurn;
        activeTurn = null;
        const rateLimited = /rate[_ -]?limit|usage_limit_reached|too_many_requests|\b429\b/i.test(preview || '');
        const errorReason = parseErrorReason(preview || '');
        // The proxy's error event carries the real HTTP status (503 for an
        // overloaded provider); fall back to 429/500 when it does not.
        const eventStatus = errorReason && errorReason.status >= 400 && errorReason.status < 600 ? errorReason.status : null;
        const statusCode = eventStatus || (rateLimited ? 429 : 500);
        try { onTurnEnd?.({...finished, statusCode, rateLimited: rateLimited || statusCode === 429, aborted: false, errorReason}); } catch (_) {}
      }
    },
  });

  function close() {
    if (!activeTurn) return;
    const finished = activeTurn;
    activeTurn = null;
    try { onTurnEnd?.({...finished, statusCode: 499, rateLimited: false, aborted: true}); } catch (_) {}
  }

  return {
    feedClient: chunk => clientParser.feed(chunk),
    feedServer: chunk => serverParser.feed(chunk),
    close,
  };
}

module.exports = {
  createJsonFieldInspector,
  createWsFrameParser,
  createWsResponsesInspector,
  inferProvider,
  inferRequestMeta,
  sanitizeModel,
};
